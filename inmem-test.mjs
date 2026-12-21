import { _electron } from 'playwright';

process.env.DASHBOARD_PORT = '3321';
process.env.FX_DATA_DIR = process.env.TEMP + '\\opencode\\fx-inmem';

const app = await _electron.launch({ args: ['electron/main.js', '.'] });
const page = await app.firstWindow();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.waitForTimeout(3000);

console.log('errors:', errors.length ? errors.join(' | ') : '(none)');
console.log('start browser:', JSON.stringify(await page.evaluate(() => window.api.invoke('browser:start'))));
await page.waitForTimeout(3000);
console.log('capture:', JSON.stringify(await page.evaluate(() => window.api.invoke('capture:run'))).slice(0, 150));
const screens = await page.evaluate(() => window.api.invoke('screens:list'));
console.log('in-memory screens:', screens.length, '| first has url:', !!(screens[0] && screens[0].url));
const read = await page.evaluate(() => window.api.invoke('screen:read', '1D.jpg'));
console.log('readScreen works:', !!read);
await page.evaluate(() => window.api.invoke('browser:stop'));
await app.close();
process.exit(0);
