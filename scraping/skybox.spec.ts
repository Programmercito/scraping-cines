import { test, expect, Page } from '@playwright/test';
import dotenv from 'dotenv';
import { CineDataProcessor, TelegramPublisher, Ciudad, Pelicula, Horario } from './common/common';

dotenv.config();

interface SkyboxDatosHorario {
  start_datetime?: string;
  start_datetime_str1?: string;
  start_datetime_str2?: string;
  tipo?: string;
}

interface SkyboxHorarioEntry {
  datos_horario?: SkyboxDatosHorario;
}

interface SkyboxDatosPelicula {
  id?: string | number;
  name?: string;
  short_name?: string;
  subtitled?: string | number;
  translated?: string | number;
}

interface SkyboxPeliculaEntry {
  datos_pelicula?: SkyboxDatosPelicula;
  horarios?: Record<string, SkyboxHorarioEntry>;
}

interface SkyboxDatosProgramacion {
  start_datetime?: string;
  start_datetime_str1?: string;
  name?: string;
}

interface SkyboxProgramacionEntry {
  datos_programacion?: SkyboxDatosProgramacion;
  peliculas?: Record<string, SkyboxPeliculaEntry>;
}

const CARTELERA_URL = 'https://ecommerce.skyboxcinemas.com.bo/skybox/online/get_data2';
const FETCH_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 5 * 60_000;
// El cron corre a las 07:50 (America/La_Paz) y Skybox a veces publica la programación
// del día recién sobre las 09:00-10:00. Esperamos con polling hasta agotar presupuesto.
// playwright.config.ts fija timeout=100min, así que 90min deja margen para el resto.
const POLL_BUDGET_MS = 90 * 60_000;

test('skybox-cochabamba', async ({ page }) => {
  const token = process.env.TOKEN;
  const chatId = process.env.CHATID;
  const cine = process.env.CINE5;
  const telegram = process.env.TELEGRAM;

  const telegramPublisher = new TelegramPublisher(token || '', chatId || '', telegram || '');

  const todayIso = getTodayIso();
  const fechaReporte = getTodayFormatted();
  const dryRun = process.env.DRY_RUN === 'TRUE';
  console.log('Skybox start', { cine, todayIso, fechaReporte, dryRun });

  let cartelera = new Map<string, Pelicula>();
  const deadline = Date.now() + POLL_BUDGET_MS;
  let attempt = 0;

  while (true) {
    attempt++;
    try {
      const raw = await fetchCartelera(page, attempt);
      cartelera = extractTodayMovies(raw, todayIso);
      console.log('Skybox poll attempt', { attempt, movies: cartelera.size });
    } catch (error) {
      console.warn('Skybox poll attempt failed', { attempt, error: String(error) });
    }

    if (cartelera.size > 0 || dryRun) {
      break;
    }
    if (Date.now() + POLL_INTERVAL_MS > deadline) {
      break;
    }
    console.log('Skybox waiting for today programacion', { attempt, retryInMs: POLL_INTERVAL_MS });
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  console.log('Skybox today movies', cartelera.size);

  if (dryRun) {
    // Verificacion local: NO tocar git ni Telegram de produccion.
    const totalHorarios = Array.from(cartelera.values()).reduce((s, p) => s + p.horarios.length, 0);
    console.log(`DRY_RUN OK -> ${cartelera.size} peliculas, ${totalHorarios} horarios`);
    console.log(JSON.stringify({ ciudades: [{ ciudad: 'Cochabamba', peliculas: Array.from(cartelera.values()) }], cine, fecha: fechaReporte }, null, 2).slice(0, 4000));
    return;
  }

  expect(
    cartelera.size,
    `Skybox: cartelera vacía o sin funciones para ${todayIso} tras ${attempt} intento(s); no se publica`
  ).toBeGreaterThan(0);

  const ciudad: Ciudad = {
    ciudad: 'Cochabamba',
    peliculas: Array.from(cartelera.values()),
  };

  const cineData = {
    ciudades: [ciudad],
    cine,
    fecha: fechaReporte,
  };

  await CineDataProcessor.processCineData(cineData, '5.json');
  await telegramPublisher.publicar(cineData, cine || '', fechaReporte);
});

async function fetchCartelera(page: Page, attempt: number): Promise<any> {
  const response = await page.request.get(CARTELERA_URL, { timeout: FETCH_TIMEOUT_MS });
  console.log('Skybox cartelera request', { url: CARTELERA_URL, attempt, status: response.status() });
  if (!response.ok()) {
    throw new Error(`Skybox get_data2 respondió HTTP ${response.status()}`);
  }
  return await response.json();
}

function extractTodayMovies(raw: any, todayIso: string): Map<string, Pelicula> {
  const programaciones = raw && !Array.isArray(raw) ? raw : {};
  const mergedByTitle = new Map<string, Pelicula>();

  for (const prgId of Object.keys(programaciones)) {
    const programacion = programaciones[prgId] as SkyboxProgramacionEntry;
    const fecha = getDatePart(String(programacion?.datos_programacion?.start_datetime ?? ''));
    if (fecha !== todayIso) {
      continue;
    }
    console.log('Skybox programacion para hoy', { prgId, name: programacion?.datos_programacion?.name });

    const peliculas = programacion?.peliculas ?? {};
    for (const movieId of Object.keys(peliculas)) {
      const entry = peliculas[movieId] ?? {};
      const datos = entry.datos_pelicula ?? {};
      const titulo = (datos.short_name || datos.name || '').trim();
      if (!titulo) {
        continue;
      }

      if (!mergedByTitle.has(titulo)) {
        mergedByTitle.set(titulo, { id: '', titulo, horarios: [] });
      }
      const peliculaData = mergedByTitle.get(titulo)!;

      const horarios = entry.horarios ?? {};
      for (const horarioId of Object.keys(horarios)) {
        const datosHorario = horarios[horarioId]?.datos_horario ?? {};
        const hora = extractTime(datosHorario);
        if (!hora) {
          continue;
        }
        peliculaData.horarios.push({
          horario: hora,
          idioma: extractIdioma(datos),
          formato: String(datosHorario.tipo ?? '').trim() || '2D',
        });
      }
      peliculaData.horarios = uniqueHorarios(peliculaData.horarios);
    }
  }

  return mergedByTitle;
}

function getTodayLaPazParts(): { year: number; month: number; day: number } {
  // El contenedor corre en UTC; "hoy" debe calcularse en la zona horaria del cine.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/La_Paz',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(new Date());
  const valueOf = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');
  return { year: valueOf('year'), month: valueOf('month'), day: valueOf('day') };
}

function getTodayIso(): string {
  const { year, month, day } = getTodayLaPazParts();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function getTodayFormatted(): string {
  const { year, month, day } = getTodayLaPazParts();
  return `${day}/${month}/${year}`;
}

function getDatePart(dateString: string): string {
  if (!dateString) return '';
  return dateString.split(/[T ]/)[0].trim();
}

function extractTime(datosHorario: SkyboxDatosHorario): string {
  for (const candidate of [datosHorario.start_datetime, datosHorario.start_datetime_str1, datosHorario.start_datetime_str2]) {
    const value = String(candidate ?? '');
    const match = value.match(/(\d{1,2}:\d{2})(?!\d)/);
    if (match) return match[1];
  }
  return '';
}

function extractIdioma(datos: SkyboxDatosPelicula): string {
  const subtitled = String(datos.subtitled ?? '') === '1';
  const translated = String(datos.translated ?? '') === '1';
  if (subtitled) return 'Subtitulada';
  if (translated) return 'Doblada';
  return '';
}

function uniqueHorarios(horarios: Horario[]): Horario[] {
  const seen = new Set<string>();
  return horarios.filter((horario) => {
    const key = `${horario.horario}|${horario.idioma}|${horario.formato}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
