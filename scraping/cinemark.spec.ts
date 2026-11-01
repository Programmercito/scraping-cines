import { test, Page } from '@playwright/test';
import dotenv from 'dotenv';
import { JsonFile, Ciudad, Pelicula, Horario, CineDataProcessor, TelegramPublisher, trackPosition } from './common/common';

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
  await page.goto('https://www.cinemark.com.bo/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(8000);
  console.log("pagina cargada");
  await cierraPopup(page);
  console.log("popup cerrado");

  // NO usar clases con hash (mui-XXXX): cambian en cada build y rompen el cron.
  // El link de cada pelicula tiene el data-testid estable "movie-link".
  await page.waitForSelector('a[data-testid="movie-link"]', { timeout: 20000 }).catch(() => {});

  // recolecto los href de cada pelicula (distintos) desde la cartelera
  const hrefs: string[] = await page.$$eval('a[data-testid="movie-link"]', (as) =>
    Array.from(new Set(as.map((a) => a.getAttribute('href') || '').filter((h) => h.startsWith('/pelicula'))))
  );
  console.log("Peliculas encontradas:", hrefs.length);

  const ciudad: Ciudad = {} as Ciudad;
  ciudad.ciudad = "Santa Cruz";
  ciudad.peliculas = [];

  for (let i = 0; i < hrefs.length; i++) {
    const url = 'https://www.cinemark.com.bo' + hrefs[i];
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    // espero el bloque de funciones (estable por data-testid) en vez del hash
    await page.waitForSelector('[data-testid="sessions"], h1', { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);
    await cierraPopup(page);
    const peli = await procesapelicula(page);
    if (!peli.titulo) {
      console.log(`  [${i}] sin titulo, salto`);
      continue;
    }
    ciudad.peliculas.push(peli);
    console.log(`  [${i}] ${peli.titulo} -> ${peli.horarios.length} horarios`);
  }

  ciudadArray.push(ciudad);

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
  const hoy = new Date();
  const dia = hoy.getDate();
  const mes = hoy.getMonth() + 1; // Los meses son indexados desde 0
  const anio = hoy.getFullYear();
  return `${dia}/${mes}/${anio}`;
}

// Lee titulo + horarios de una pelicula SIN depender de clases con hash.
async function procesapelicula(page: Page): Promise<Pelicula> {
  const peli = {} as Pelicula;

  // titulo: primer h1 de la pagina de detalle
  const titulo = page.locator('h1').first();
  peli.titulo = ((await titulo.count()) > 0 ? (await titulo.innerText()) : '').trim();
  peli.horarios = [];

  // Para cada horario subo al ancestro mas chico que tenga una cabecera de idioma ("·").
  // De esa misma cabecera saco formato (p ej "2D") y idioma (p ej "Doblada").
  const extracted = await page.evaluate(() => {
    const scope = document.querySelector('[data-testid="sessions"]') || document.body;
    const items = Array.from(scope.querySelectorAll('.showtime-card-item')) as HTMLElement[];

    const clean = (s: string | null) => (s || '').trim();

    return items.map((item) => {
      let anc: HTMLElement | null = item;
      let headers: string[] = [];
      while (anc && anc !== scope.parentElement) {
        const hs = Array.from(anc.querySelectorAll('p.MuiTypography-body2'))
          .filter((p) => !p.closest('.showtime-card-item'))
          .map((p) => clean(p.textContent))
          .filter(Boolean);
        if (hs.some((x) => x.includes('·'))) { headers = hs; break; }
        anc = anc.parentElement as HTMLElement;
      }
      const idiomaRaw = headers.find((h) => h.includes('·')) || '';
      const formato = headers.find((h) => !h.includes('·')) || '';
      const idioma = idiomaRaw.replace('·', '').trim();
      const horario = clean(item.textContent).replace(/hs/gi, '').trim();
      return { horario, idioma, formato };
    });
  });

  for (const h of extracted) {
    if (!h.horario) continue;
    peli.horarios.push({ horario: h.horario, idioma: h.idioma, formato: h.formato } as Horario);
  }

  return peli;
}
