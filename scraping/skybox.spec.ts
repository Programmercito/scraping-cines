import { test, expect } from '@playwright/test';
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
}

interface SkyboxProgramacionEntry {
  datos_programacion?: SkyboxDatosProgramacion;
  peliculas?: Record<string, SkyboxPeliculaEntry>;
}

test('skybox-cochabamba', async ({ page }) => {
  const token = process.env.TOKEN;
  const chatId = process.env.CHATID;
  const cine = process.env.CINE5;
  const telegram = process.env.TELEGRAM;

  const telegramPublisher = new TelegramPublisher(token || '', chatId || '', telegram || '');

  const carteleraUrl = 'https://ecommerce.skyboxcinemas.com.bo/skybox/online/get_data2';
  const response = await page.request.get(carteleraUrl);
  console.log('Skybox cartelera request', { url: carteleraUrl, status: response.status() });
  expect(response.ok()).toBeTruthy();

  const raw = await response.json();
  const programaciones = raw && !Array.isArray(raw) ? raw : {};
  const programacionIds = Object.keys(programaciones);
  console.log('Skybox cartelera loaded', { programacionCount: programacionIds.length });

  const todayIso = getTodayIso();
  const fechaReporte = getTodayFormatted();

  const peliculasMap = new Map<string, Pelicula>();

  for (const prgId of programacionIds) {
    const programacion = programaciones[prgId] as SkyboxProgramacionEntry;
    const fecha = getDatePart(String(programacion?.datos_programacion?.start_datetime ?? ''));
    if (fecha !== todayIso) {
      console.log('Skybox skipped programacion', { prgId, fecha, todayIso });
      continue;
    }

    const peliculas = programacion?.peliculas ?? {};
    for (const movieId of Object.keys(peliculas)) {
      const entry = peliculas[movieId] ?? {};
      const datos = entry.datos_pelicula ?? {};
      const titulo = (datos.short_name || datos.name || '').trim();
      if (!titulo) continue;

      const key = `${prgId}-${movieId}`;
      if (!peliculasMap.has(key)) {
        peliculasMap.set(key, { id: '', titulo, horarios: [] });
      }
      const peliculaData = peliculasMap.get(key)!;

      const horarios = entry.horarios ?? {};
      for (const horarioId of Object.keys(horarios)) {
        const datosHorario = horarios[horarioId]?.datos_horario ?? {};
        const hora = extractTime(datosHorario);
        if (!hora) continue;
        peliculaData.horarios.push({
          horario: hora,
          idioma: extractIdioma(datos),
          formato: String(datosHorario.tipo ?? '').trim() || '2D',
        });
      }
      peliculaData.horarios = uniqueHorarios(peliculaData.horarios);
    }
  }

  const mergedByTitle = new Map<string, Pelicula>();
  for (const pelicula of peliculasMap.values()) {
    const existing = mergedByTitle.get(pelicula.titulo);
    if (existing) {
      existing.horarios = uniqueHorarios([...existing.horarios, ...pelicula.horarios]);
    } else {
      mergedByTitle.set(pelicula.titulo, { ...pelicula, horarios: [...pelicula.horarios] });
    }
  }

  console.log('Skybox today movies', mergedByTitle.size);
  expect(
    mergedByTitle.size,
    `Skybox: cartelera vacía o sin funciones para ${todayIso}; no se publica`
  ).toBeGreaterThan(0);

  const ciudad: Ciudad = {
    ciudad: 'Cochabamba',
    peliculas: Array.from(mergedByTitle.values()),
  };

  const cineData = {
    ciudades: [ciudad],
    cine,
    fecha: fechaReporte,
  };

  await CineDataProcessor.processCineData(cineData, '5.json');
  await telegramPublisher.publicar(cineData, cine || '', fechaReporte);
});

function getTodayIso(): string {
  const hoy = new Date();
  const year = hoy.getFullYear();
  const month = String(hoy.getMonth() + 1).padStart(2, '0');
  const day = String(hoy.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getTodayFormatted(): string {
  const hoy = new Date();
  const day = hoy.getDate();
  const month = hoy.getMonth() + 1;
  const year = hoy.getFullYear();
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
