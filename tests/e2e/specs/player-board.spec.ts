import { test, expect, request as playwrightRequest } from '@playwright/test';
import { io } from 'socket.io-client';

const backendUrl = process.env.E2E_BACKEND_URL ?? 'http://127.0.0.1:3100';
const baseUrl = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:4173';

test('jogador: tabuleiro abre tático no celular e volta ao mapa inteiro', async ({ browser }) => {
  const api = await playwrightRequest.newContext();
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const password = 'Test123!';
  async function register(prefix: string) {
    const username = `${prefix}-${suffix}`.slice(0, 40);
    const email = `${username}@test.dev`;
    const reg = await api.post(`${backendUrl}/api/auth/register`, { data: { username, email, password } });
    expect(reg.status()).toBe(201);
    const regBody = (await reg.json()) as { user: { id: string } };
    const login = await api.post(`${backendUrl}/api/auth/login`, { data: { identifier: username, password } });
    const body = (await login.json()) as { token: string };
    return { username, email, token: body.token, id: regBody.user.id };
  }
  const dm = await register('t-dm');
  const player = await register('t-p');
  const created = await api.post(`${backendUrl}/api/tables/create`, {
    headers: { Authorization: `Bearer ${dm.token}` },
    data: { name: `Tabuleiro ${suffix}` },
  });
  const table = (await created.json()) as { _id: string; inviteCode: string; activeScene?: string };
  await api.post(`${backendUrl}/api/tables/join`, {
    headers: { Authorization: `Bearer ${player.token}` },
    data: { inviteCode: table.inviteCode },
  });

  const socket = io(backendUrl, { auth: { token: dm.token }, transports: ['websocket'], reconnection: false });
  await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
  const ack = (event: string, payload: unknown) =>
    new Promise<{ tableId?: string; revision?: number }>((resolve) => socket.emit(event, payload, resolve));
  let sceneId = table.activeScene ?? '';
  socket.on('sessionSnapshot', (snap: { activeScene?: { _id?: string } }) => {
    if (snap?.activeScene?._id) sceneId = snap.activeScene._id;
  });
  await ack('joinTable', { tableId: table._id });
  if (!sceneId) throw new Error('sem cena');
  await ack('requestUpdateSessionStatus', { tableId: table._id, newStatus: 'PREPARING' });
  await ack('requestPlaceToken', {
    tableId: table._id,
    sceneId,
    squareId: 'sq-190',
    name: 'Heroína',
    size: 'Pequeno/Médio',
    movement: 9,
    ownerId: player.id,
  });
  await ack('requestUpdateSessionStatus', { tableId: table._id, newStatus: 'LIVE' });
  await new Promise((resolve) => setTimeout(resolve, 500));
  socket.close();

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript((token) => localStorage.setItem('authToken', token as string), player.token);
  const page = await context.newPage();
  await page.goto(`${baseUrl}/play/${table._id}`, { waitUntil: 'domcontentloaded' });
  await page.locator('.player-board').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1200);

  const transform = await page.locator('.board-camera').evaluate((el) => getComputedStyle(el).transform);
  const scale = Number(transform.match(/matrix\(([^,]+)/)?.[1] ?? 0);
  await page.screenshot({ path: '/tmp/opencode/shots/mobile-tactical.png' });
  expect(scale).toBeGreaterThan(1.1);

  await page.getByRole('button', { name: 'Ver mapa inteiro' }).click();
  await page.waitForTimeout(400);
  const fitTransform = await page.locator('.board-camera').evaluate((el) => getComputedStyle(el).transform);
  const fitScale = Number(fitTransform.match(/matrix\(([^,]+)/)?.[1] ?? 0);
  await page.screenshot({ path: '/tmp/opencode/shots/mobile-fit.png' });
  expect(fitScale).toBeCloseTo(1, 1);

  await context.close();
  await api.delete(`${backendUrl}/api/tables/${table._id}`, {
    headers: { Authorization: `Bearer ${dm.token}` },
  });
  await api.dispose();
});
