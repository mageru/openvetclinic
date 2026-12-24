import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import pg from 'pg';
import { applyWindow, grayValues, jpegGrayValues, parseDicom, valueRange } from '../dist/shared/dicom.js';
import { dicom } from './dicom-fixture.mjs';

test('DICOM parser handles transfer syntaxes, window/level and bad input', () => {
  for (const syntax of ['1.2.840.10008.1.2', '1.2.840.10008.1.2.1', '1.2.840.10008.1.2.2']) {
    const file = parseDicom(dicom({ syntax, pixels: [-1000, 0, 40, 3000], signed: true, intercept: 10, sequence: true }));
    assert.equal(file.unsupported, '');
    assert.equal(file.image.columns, 2);
    assert.deepEqual(file.image.window, { center: 40, width: 400 });
    assert.deepEqual([...grayValues(file.image, 0)], [-990, 10, 50, 3010]);
    assert.ok(file.metadata.some(([label, value]) => label === 'Patient name' && value === 'Biscuit Demo'));
    assert.ok(file.metadata.some(([label, value]) => label === 'Study date' && value === '2026-03-04'));
  }
  const rgba = new Uint8ClampedArray(12);
  applyWindow(new Float32Array([-1000, 40, 3000]), 40, 400, false, rgba);
  assert.deepEqual([rgba[0], rgba[4], rgba[8]], [0, 128, 255]);
  applyWindow(new Float32Array([-1000, 40, 3000]), 40, 400, true, rgba);
  assert.deepEqual([rgba[0], rgba[8], rgba[11]], [255, 0, 255]);
  assert.deepEqual(valueRange(new Float32Array([0, 99])), { center: 50, width: 100 });
  assert.match(parseDicom(dicom({ syntax: '1.2.840.10008.1.2.4.90', syntaxOnly: true })).unsupported, /compressed/);
  const jpeg = parseDicom(dicom({ syntax: '1.2.840.10008.1.2.4.50', fragment: [0xff, 0xd8, 0xff, 0xd9] }));
  assert.deepEqual([...jpeg.image.jpeg[0]], [0xff, 0xd8, 0xff, 0xd9]);
  const rescaled = parseDicom(dicom({ syntax: '1.2.840.10008.1.2.4.50', fragment: [0xff, 0xd8, 0xff, 0xd9], intercept: -1024 })).image;
  assert.deepEqual([...jpegGrayValues(rescaled, new Uint8ClampedArray([0, 0, 0, 255, 200, 200, 200, 255]))], [-1024, -824]);
  assert.deepEqual(rescaled.window, { center: 40, width: 400 });
  assert.equal(jpeg.image.aspect, 1);
  assert.equal(parseDicom(dicom({ spacing: '0.5\\0.25' })).image.aspect, 2);
  assert.equal(parseDicom(dicom({ spacing: '0\\0' })).image.aspect, 1);
  assert.throws(() => parseDicom(Buffer.from('not dicom')), /not a DICOM/);
  assert.throws(() => parseDicom(dicom({}).subarray(0, -3)), /truncated/);
});

test('DICOM uploads, encrypted PACS settings, search, worklist linking and retrieval', { timeout: 60_000 }, async t => {
  const connectionString = process.env.DATABASE_URL || 'postgresql://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic';
  const name = 'ovc_dicom_' + Date.now();
  const adminDb = new pg.Client({ connectionString });
  await adminDb.connect();
  await adminDb.query(`CREATE DATABASE ${name}`);
  const url = new URL(connectionString);
  url.pathname = '/' + name;
  const port = Number(process.env.TEST_PORT ?? 3001) + 100;
  const base = `http://127.0.0.1:${port}`;
  const env = { ...process.env, DATABASE_URL: url.href, PORT: String(port), APP_ORIGIN: base, NODE_ENV: 'test', PACS_ALLOW_PRIVATE_NETWORK: '1' };
  const instance = dicom({});
  const studyUid = '1.2.826.0.1.3680043.2.1';
  const seen = [];
  const json = value => ({ 'Value': [value] });
  const pacs = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    if (req.headers.authorization !== 'Basic ' + Buffer.from('clinic:pacs-secret').toString('base64')) return res.writeHead(401).end();
    const path = new URL(req.url, 'http://pacs').pathname;
    if (path.includes('/series/')) {
      res.writeHead(200, { 'Content-Type': 'multipart/related; type="application/dicom"; boundary=frontier' });
      return res.end(Buffer.concat([Buffer.from('--frontier\r\nContent-Type: application/dicom\r\n\r\n'), instance, Buffer.from('\r\n--frontier--\r\n')]));
    }
    res.writeHead(200, { 'Content-Type': 'application/dicom+json' });
    res.end(JSON.stringify([path.endsWith('/instances')
      ? { '0020000E': json('1.2.3'), '00080018': json('1.2.3.4'), '00200013': json(1) }
      : { '0020000D': json(studyUid), '00080020': json('20260304'), '00080061': json('DX'), '00081030': json('Thorax'),
        '00100010': { Value: [{ Alphabetic: 'Biscuit^Demo' }] } }]));
  });
  let server, db;
  t.after(async () => {
    if (server && server.exitCode === null) { const closed = once(server, 'close'); server.kill(); await closed; }
    pacs.close();
    if (db) await db.end();
    await adminDb.query(`DROP DATABASE ${name} WITH (FORCE)`);
    await adminDb.end();
  });
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  server = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: 'ignore' });
  pacs.listen(0, '127.0.0.1');
  await once(pacs, 'listening');
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/health')).status < 500) break; } catch { /* starting */ }
    if (i > 100) throw new Error('server did not start');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  async function request(path, cookie, status, method = 'GET', body) {
    const res = await fetch(base + '/api/v1/' + path, {
      method, headers: { ...(cookie && { Cookie: cookie }), ...(method !== 'GET' && { 'Content-Type': 'application/json', Origin: base }) },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    const bytes = Buffer.from(await res.arrayBuffer());
    const data = res.headers.get('content-type')?.includes('json') ? JSON.parse(bytes.toString()) : bytes;
    assert.equal(res.status, status, `${method} ${path}: ${bytes.toString().slice(0, 300)}`);
    return { data, res };
  }
  async function login(who) {
    const { res } = await request('auth/login', null, 200, 'POST', { email: who + '@willowcreek.vet', password: 'demo1234' });
    return res.headers.get('set-cookie').split(';')[0];
  }
  const [admin, vet, reception] = [await login('admin'), await login('maya'), await login('avery')];
  const { rows: [{ id: patient }] } = await db.query('SELECT id FROM registry.patient ORDER BY id LIMIT 1');
  const imaging = 'patients/' + patient + '/imaging';

  await t.test('DICOM attachments above the image limit upload and download intact', async () => {
    const path = 'patients/' + patient + '/attachments';
    const large = Buffer.concat([dicom({}), Buffer.alloc(7 * 1024 * 1024)]);
    const body = { category: 'radiograph', title: 'Thorax', file_name: 'thorax.dcm', mime_type: 'application/dicom',
      content_base64: large.toString('base64') };
    await request(path, null, 413, 'POST', body);
    await request(path, 'ovc_session=forged', 413, 'POST', body);
    await request(path, reception, 413, 'POST', body);
    const { data: row } = await request(path, vet, 201, 'POST', body);
    assert.equal(row.size_bytes, large.length);
    assert.ok((await request(path + '/' + row.id + '/content', vet, 200)).data.equals(large));
    await request(path, vet, 400, 'POST', { ...body, content_base64: Buffer.from('nope'.repeat(50)).toString('base64') });
    await request(path, vet, 400, 'POST', { ...body, mime_type: 'application/pdf', file_name: 'a.pdf' });
  });

  await t.test('unconfigured PACS falls back safely and settings are admin only', async () => {
    assert.deepEqual((await request('imaging/status', vet, 200)).data, { pacs: false });
    assert.match((await request('imaging/studies?patient_name=Biscuit', vet, 409)).data.message, /No PACS is connected/);
    await request('integrations/pacs', vet, 403);
    await request('imaging/worklist', reception, 403);
    assert.equal((await request('integrations/pacs', admin, 200)).data.has_secret, false);
    await request('integrations/pacs/test', admin, 409, 'POST');
  });

  const settings = () => ({ enabled: true, base_url: `http://127.0.0.1:${pacs.address().port}/dicom-web`,
    auth_type: 'basic', username: 'clinic', secret: 'pacs-secret' });

  await t.test('credentials are encrypted, never returned, and bound to the server they were entered for', async () => {
    const { data } = await request('integrations/pacs', admin, 200, 'PUT', settings());
    assert.equal(data.has_secret, true);
    assert.ok(!JSON.stringify(data).includes('pacs-secret'));
    const { rows: [stored] } = await db.query('SELECT secret_encrypted FROM integrations.pacs_config');
    assert.match(stored.secret_encrypted, /^enc:v1:/);
    assert.ok(!stored.secret_encrypted.includes('pacs-secret'));
    await request('integrations/pacs', admin, 200, 'PUT', { ...settings(), secret: undefined });
    await request('integrations/pacs', admin, 400, 'PUT', { ...settings(), secret: undefined, base_url: 'http://127.0.0.1:1/other' });
    await request('integrations/pacs', admin, 400, 'PUT', { ...settings(), base_url: 'http://user:pw@127.0.0.1/dicom-web' });
    await request('integrations/pacs/test', admin, 200, 'POST');
    await request('integrations/pacs', admin, 200, 'PUT', { ...settings(), base_url: 'http://93.184.216.34/dicom-web' });
    assert.match((await request('integrations/pacs/test', admin, 400, 'POST')).data.message, /private network/);
    await request('integrations/pacs', admin, 200, 'PUT', settings());
  });

  await t.test('worklist request, study search, linking and image retrieval', async () => {
    const { data: order } = await request(imaging + '/orders', vet, 201, 'POST', { modality: 'DX', description: 'Thorax' });
    assert.match(order.accession_number, /^OVC[0-9A-F]{12}$/);
    await db.query(`INSERT INTO clinical.imaging_order (tenant_id,location_id,patient_id,modality,description,accession_number,ordered_by,created_at)
      SELECT tenant_id,location_id,patient_id,modality,'Backlog','OLD'||n,ordered_by,created_at - interval '1 day'
      FROM clinical.imaging_order, generate_series(1,200) n WHERE id=$1`, [order.id]);
    assert.ok((await request('imaging/worklist', vet, 200)).data.some(row => row.id === order.id));
    await request('imaging/studies', vet, 400);
    await request('imaging/studies?patient_name=*', vet, 400);
    const { data: results } = await request('imaging/studies?patient_name=Bis*cuit', vet, 200);
    assert.equal(results[0].patient_name, 'Biscuit Demo');
    assert.ok(seen.at(-1).url.includes('PatientName=*Biscuit*'));
    await request(imaging + '/studies', vet, 400, 'POST', { study_instance_uid: '../x' });
    await request(imaging + '/studies', vet, 404, 'POST', { study_instance_uid: '9.9' });
    const { data: study } = await request(imaging + '/studies', vet, 201, 'POST', { study_instance_uid: studyUid, order_id: order.id });
    assert.equal(study.study_date, '2026-03-04');
    await request(imaging + '/studies', vet, 409, 'POST', { study_instance_uid: studyUid });
    assert.equal((await request(imaging, vet, 200)).data.orders[0].status, 'completed');
    const { data: instances } = await request(`${imaging}/studies/${study.id}/instances`, vet, 200);
    const path = `${imaging}/studies/${study.id}/series/${instances[0].series_uid}/instances/${instances[0].sop_uid}`;
    assert.ok((await request(path, vet, 200)).data.equals(instance));
    await request(path, reception, 403);
    const { rows: [{ id: other }] } = await db.query('SELECT id FROM registry.patient WHERE id<>$1 ORDER BY id LIMIT 1', [patient]);
    await request(path.replace(patient, other), vet, 404);
    await request(`${imaging}/studies/${study.id}`, vet, 200, 'DELETE');
    assert.equal((await request(imaging, vet, 200)).data.orders[0].status, 'requested');
  });

  await t.test('disabling restores the fallback', async () => {
    await request('integrations/pacs', admin, 200, 'PUT', { ...settings(), enabled: false });
    assert.equal((await request('imaging/status', vet, 200)).data.pacs, false);
    await request('imaging/studies?patient_name=Biscuit', vet, 409);
  });
});
