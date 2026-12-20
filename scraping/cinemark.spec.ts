import { test, Page } from '@playwright/test';
import dotenv from 'dotenv';
import { JsonFile, Ciudad, Pelicula, Horario, CineDataProcessor, TelegramPublisher, trackPosition } from './common/common';

const CINEMARK_URL = 'https://www.cinemark.com.bo';
const MOVIE_LINK_SELECTOR = 'a[data-testid="movie-link"]';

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

  console.log("Iniciando");
  await navega(page, CINEMARK_URL);
  console.log("pagina cargada");
  await cierraPopup(page);
  // La cartelera se completa progresivamente; esperar evita capturar solo los
  // primeros elementos renderizados por Next.js.
  await page.waitForTimeout(8000);
  console.log("popup cerrado");

  // El sitio carga parte de la cartelera en el cliente. No continuar silenciosamente
  // si cambia el selector o la página entrega una respuesta incompleta.
  await page.waitForSelector(
    `${MOVIE_LINK_SELECTOR}, a[href*="/pelicula/"]`,
    { state: 'attached', timeout: 30000 }
  );

  const hrefs: string[] = await page.evaluate(() => {
    const stable = Array.from(document.querySelectorAll('a[data-testid="movie-link"]'));
    const links = stable.length > 0
      ? stable
      : Array.from(document.querySelectorAll('a[href*="/pelicula/"]'))
        .filter((a) => !a.matches('[data-testid="hero-banner"]'));
    return Array.from(new Set(
      links.map((a) => a.getAttribute('href') || '').filter((h) => /^\/pelicula\/[^/]+$/.test(h))
    ));
  });
  if (hrefs.length === 0) {
    throw new Error('Cinemark cargó la página, pero no entregó enlaces de películas.');
  }
  console.log("Peliculas encontradas:", hrefs.length);

  const ciudad: Ciudad = {} as Ciudad;
  ciudad.ciudad = "Santa Cruz";
  ciudad.peliculas = [];

  for (let i = 0; i < hrefs.length; i++) {
    const url = new URL(hrefs[i], CINEMARK_URL).toString();
    await navega(page, url);
    await page.waitForSelector('h1, [data-testid="movie-title"]', { timeout: 30000 });
    await cierraPopup(page);
    // Los horarios llegan después del HTML inicial mediante una petición del cliente.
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
