import { test, Page } from '@playwright/test';
import dotenv from 'dotenv';
import { JsonFile, Ciudad, Pelicula, Horario, CineDataProcessor, TelegramPublisher, trackPosition } from './common/common';

const CINEMARK_URL = 'https://www.cinemark.com.bo';
const MOVIE_LINK_SELECTOR = 'a[data-testid="movie-link"]';
const SCRAPER_BUILD = 'cinemark-bff-showtimes-v1';

test('cinemark', async ({ page }) => {

  const ciudadArray: Ciudad[] = [];
  dotenv.config();

  await trackPosition(page);

  const token = process.env.TOKEN;
  const chatId = process.env.CHATID;
  const cine = process.env.CINE4;
  const telegram = process.env.TELEGRAM;

  // Crear instancia de TelegramPublisher
  const telegramPublisher = new TelegramPublisher(token || '', chatId || '', telegram || '');

  const dryRun = process.env.DRY_RUN === 'TRUE';

  console.log(`[CINEMARK SCRAPER] BUILD=${SCRAPER_BUILD} SOURCE=dynamic-showtimes-api`);
  console.log("Iniciando");
  await navega(page, CINEMARK_URL);
  console.log("pagina cargada");
  await cierraPopup(page);
  console.log("popup cerrado");

  // Cinemark carga la cartelera desde su BFF. Leer la API evita depender del
  // HTML y de que los componentes React hayan terminado de renderizar.
  let ciudad = await obtieneCarteleraDesdeApi(page);

  // Fallback para no perder la cartelera si el BFF cambia temporalmente.
  if (!ciudad) {
    console.warn('API de Cinemark no disponible; usando el DOM renderizado.');
    await page.waitForTimeout(8000);
    ciudad = await obtieneCarteleraDesdeDom(page);
  }

  ciudadArray.push(ciudad);
  const totalHorarios = ciudad.peliculas.reduce((total, pelicula) => total + pelicula.horarios.length, 0);
  if (totalHorarios === 0) {
    throw new Error('Cinemark no entregó ningún horario; se evita guardar/publicar una cartelera vacía.');
  }

  // creao un objeto cine con las ciudades y la fecha
  const cineData = {
    ciudades: ciudadArray,
    cine: cine,
    fecha: await diahoycompleto()
  };

  if (dryRun) {
    // Verificacion local: NO tocar git ni Telegram de produccion.
    const total = ciudadArray.reduce((s, c) => s + c.peliculas.length, 0);
    const horarios = ciudadArray.reduce((s, c) => s + c.peliculas.reduce((a, p) => a + p.horarios.length, 0), 0);
    console.log(`DRY_RUN OK -> ${total} peliculas, ${horarios} horarios`);
    console.log(JSON.stringify(cineData, null, 2).slice(0, 4000));
    return;
  }

  // Procesar y guardar datos del cine
  await CineDataProcessor.processCineData(cineData, "4.json");

  // Publicar en Telegram
  await telegramPublisher.publicar(cineData, cine || '', await diahoycompleto());
});

const SANTA_CRUZ_THEATER_ID = 2800;

type ApiShowtime = {
  movieId?: string;
  movieName?: string;
  corporateId?: string;
  language?: { name?: string };
  formats?: Array<{ name?: string }>;
  sessionFormat?: string;
  sessionDisplayDate?: string;
  sessionDateTime?: string;
};

async function obtieneCarteleraDesdeApi(page: Page): Promise<Ciudad | null> {
  try {
    await page.waitForTimeout(8000);
    const hrefs = await extraeHrefsPeliculas(page);
    if (hrefs.length === 0) {
      throw new Error('Cinemark no entregó enlaces de películas');
    }

    const peliculas: Pelicula[] = [];
    for (const href of hrefs) {
      const showtimesResponsePromise = page.waitForResponse((response) => {
        if (!response.url().includes('/api/cinema/showtimes?')) return false;
        const requestUrl = new URL(response.url());
        return requestUrl.searchParams.get('theater') === String(SANTA_CRUZ_THEATER_ID);
      }, { timeout: 30000 }).catch(() => null);

      await navega(page, new URL(href, CINEMARK_URL).toString());
      await cierraPopup(page);

      const showtimesResponse = await showtimesResponsePromise;
      const titulo = await obtieneTitulo(page);
      if (!showtimesResponse || !showtimesResponse.ok()) {
        console.warn(`  ${titulo}: no se recibió showtimes`);
        continue;
      }

      const showtimesPayload = await showtimesResponse.json() as { data?: ApiShowtime[] };
      const today = fechaBoliviaIso();
      const showtimes = (showtimesPayload.data || []).filter((showtime) => {
        const date = showtime.sessionDisplayDate || showtime.sessionDateTime?.slice(0, 10);
        return date === today;
      });

      // La página puede quedar posicionada en una fecha futura (por ejemplo,
      // 29/DIC). Si la API respondió correctamente pero no tiene funciones
      // para hoy, no leer el DOM: el DOM reflejaría esa fecha seleccionada y
      // contaminaría la cartelera de hoy.
      if (showtimes.length === 0) {
        console.log(`  ${titulo}: sin horarios para ${today}; se ignora la fecha seleccionada en pantalla`);
        continue;
      }

      const horarios = showtimes
        .filter((showtime) => showtime.sessionDateTime)
        .map((showtime) => ({
          horario: horaBolivia(showtime.sessionDateTime as string),
          idioma: showtime.language?.name || '',
          formato: showtime.formats?.[0]?.name || showtime.sessionFormat || '',
        } as Horario));

      // La API también devuelve próximos estrenos, que correctamente no tienen
      // funciones hoy. No deben aparecer en la cartelera publicada.
      if (horarios.length === 0) {
        continue;
      }

      const tituloFinal = showtimes[0]?.movieName || titulo;
      peliculas.push({
        id: showtimes[0]?.movieId || '',
        titulo: tituloFinal,
        horarios,
      });
      console.log(`  ${tituloFinal} -> ${horarios.length} horarios`);
    }

    console.log("Peliculas con horarios:", peliculas.length);
    return { ciudad: "Santa Cruz", peliculas };
  } catch (error) {
    console.warn(`No se pudo leer la API de Cinemark: ${String(error)}`);
    return null;
  }
}

async function extraeHrefsPeliculas(page: Page): Promise<string[]> {
  await page.waitForSelector(
    `${MOVIE_LINK_SELECTOR}`,
    { state: 'attached', timeout: 30000 }
  );

  return page.evaluate(() => {
    // La portada también contiene carruseles de destacados/próximos estrenos.
    // Solo los cards de la grilla de Cartelera representan la cartelera
    // principal; no debemos abrir todos los enlaces disponibles.
    const links = Array.from(document.querySelectorAll('a[data-testid="movie-link"]'))
      .filter((a) => a.closest('.MuiGrid-grid-md-3') !== null);

    return Array.from(new Set(
      links.map((a) => a.getAttribute('href') || '').filter((h) => /^\/pelicula\/[^/]+$/.test(h))
    ));
  });
}

async function obtieneTitulo(page: Page): Promise<string> {
  const titulo = page.locator('[data-testid="movie-title"], h1, h2').first();
  return ((await titulo.count()) > 0 ? await titulo.innerText() : '').trim();
}

function horaBolivia(isoDate: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/La_Paz',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(isoDate));
  const hour = parts.find((part) => part.type === 'hour')?.value || '';
  const minute = parts.find((part) => part.type === 'minute')?.value || '';
  return `${hour === '24' ? '00' : hour}:${minute}`;
}

function fechaBoliviaIso(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/La_Paz',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const year = parts.find((part) => part.type === 'year')?.value || '';
  const month = parts.find((part) => part.type === 'month')?.value || '';
  const day = parts.find((part) => part.type === 'day')?.value || '';
  return `${year}-${month}-${day}`;
}

async function obtieneCarteleraDesdeDom(page: Page): Promise<Ciudad> {
  const hrefs = await extraeHrefsPeliculas(page);
  if (hrefs.length === 0) {
    throw new Error('Cinemark cargó la página, pero no entregó enlaces de películas.');
  }
  console.log("Peliculas encontradas:", hrefs.length);

  const ciudad: Ciudad = { ciudad: "Santa Cruz", peliculas: [] };
  for (let i = 0; i < hrefs.length; i++) {
    const url = new URL(hrefs[i], CINEMARK_URL).toString();
    await navega(page, url);
    await page.waitForSelector('h1, [data-testid="movie-title"]', { timeout: 30000 });
    await cierraPopup(page);
    await page.waitForSelector('.showtime-card-item', { state: 'attached', timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(500);
    const peli = await procesapelicula(page);
    if (!peli.titulo) {
      console.log(`  [${i}] sin titulo, salto`);
      continue;
    }
    ciudad.peliculas.push(peli);
    console.log(`  [${i}] ${peli.titulo} -> ${peli.horarios.length} horarios`);
  }
  return ciudad;
}

async function navega(page: Page, url: string) {
  let ultimoError: unknown;
  for (let intento = 1; intento <= 3; intento++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      return;
    } catch (error) {
      ultimoError = error;
      if (intento < 3) await page.waitForTimeout(1500 * intento);
    }
  }
  throw new Error(`No se pudo cargar ${url}: ${String(ultimoError)}`);
}

async function cierraPopup(page: Page) {
  // cookie modal: los hashes cambian, priorizo texto estable primero
  const cookies = [
    'button:has-text("Acepto")',
    'button:has-text("Aceptar")',
    '.modal-cookies__accept-button',
  ];
  for (const sel of cookies) {
    try {
      const l = page.locator(sel);
      if (await l.count() > 0) { await l.first().click({ timeout: 2000 }); }
    } catch (e) { /* ignore */ }
  }
  // movie modal
  try {
    const button = page.locator('.close.closeMovie');
    if (await button.count() > 0) {
      await button.nth(0).click({ timeout: 2000 });
    }
  } catch (e) { /* ignore */ }
}

// funcion con la fecha de hoy dia mes a;o
async function diahoycompleto() {
  const hoy = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/La_Paz' }));
  const dia = hoy.getDate();
  const mes = hoy.getMonth() + 1; // Los meses son indexados desde 0
  const anio = hoy.getFullYear();
  return `${dia}/${mes}/${anio}`;
}

// Lee titulo + horarios de una pelicula SIN depender de clases con hash.
async function procesapelicula(page: Page): Promise<Pelicula> {
  const peli = {} as Pelicula;

  // Preferir identificadores semánticos; h1 queda como respaldo.
  const titulo = page.locator('[data-testid="movie-title"], h1, h2').first();
  peli.titulo = ((await titulo.count()) > 0 ? (await titulo.innerText()) : '').trim();
  peli.horarios = [];

  // Para cada horario subo al ancestro mas chico que tenga una cabecera de idioma ("·").
  // De esa misma cabecera saco formato (p ej "2D") y idioma (p ej "Doblada").
  const extracted = await page.evaluate(() => {
    const scope = document.querySelector('[data-testid="sessions"]') || document.body;
    const items = Array.from(scope.querySelectorAll(
      '[data-testid="showtime-card-item"], .showtime-card-item'
    )) as HTMLElement[];

    const clean = (s: string | null) => (s || '').trim();

    return items.map((item) => {
      let anc: HTMLElement | null = item;
      let headers: string[] = [];
      while (anc && anc !== scope.parentElement) {
        const hs = Array.from(anc.querySelectorAll('p, span'))
          .filter((p) => !p.closest('.showtime-card-item'))
          .map((p) => clean(p.textContent))
          .filter(Boolean);
        if (hs.some((x) => x.includes('·'))) { headers = hs; break; }
        anc = anc.parentElement as HTMLElement;
      }
      const idiomaRaw = headers.find((h) => h.includes('·')) || '';
      const formato = headers.find((h) => !h.includes('·')) || '';
      const idioma = idiomaRaw.replace('·', '').trim();
      const horario = clean(item.textContent).match(/\b\d{1,2}:\d{2}/)?.[0] || '';
      return { horario, idioma, formato };
    });
  });

  for (const h of extracted) {
    if (!h.horario) continue;
    peli.horarios.push({ horario: h.horario, idioma: h.idioma, formato: h.formato } as Horario);
  }

  return peli;
}
