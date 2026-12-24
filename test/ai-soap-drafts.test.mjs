import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import pg from 'pg';

test('BYO LLM AI SOAP drafts: config encryption, graceful unconfigured fallback, review-before-sign, and audit trail', { timeout: 30_000 }, async t => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgres://ovc_demo:ovc_demo@127.0.0.1:55432/openvetclinic');
  const maintenance = new pg.Client({ connectionString: url.href });
  const dbName = 'ovc_ai_scribe_' + randomBytes(8).toString('hex');
  await maintenance.connect();
  let db, app, mockLlm;
  t.after(async () => {
    if (app && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, 'exit');
      app.kill();
      await exited;
    }
    if (mockLlm?.listening) await new Promise(resolve => mockLlm.close(resolve));
    await db?.end();
    await maintenance.query('DROP DATABASE IF EXISTS ' + dbName);
    await maintenance.end();
  });

  let llmMode = 'openai_ok';
  const llmRequests = [];
  mockLlm = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      llmRequests.push({ url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      if (llmMode === 'error_500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream failure' } }));
        return;
      }
      if (llmMode === 'bad_json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'not valid json at all' } }] }));
        return;
      }
      if (req.url?.endsWith('/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          content: [{
            type: 'text',
            text: JSON.stringify({
              subjective: 'Owner reports mild itching around both ears for 3 days.',
              objective: 'Bilateral mild erythema of external ear canals; intact tympanic membranes.',
              assessment: 'Suspected bilateral otitis externa.',
              plan: 'Perform ear cytology and initiate topical ear cleaner pending results.',
            }),
          }],
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              subjective: 'Owner reports mild intermittent cough for 2 days; appetite normal.',
              objective: 'Bright, alert, responsive. Lungs auscultate clear bilaterally; mild tracheal sensitivity.',
              assessment: 'Suspected mild tracheobronchitis; rule out environmental irritation.',
              plan: 'Rest, harness instead of collar, recheck in 5 days or sooner if lethargy develops.',
            }),
          },
        }],
      }));
    });
  });
  await new Promise(resolve => mockLlm.listen(0, '127.0.0.1', resolve));
  const llmPort = mockLlm.address().port;
  const mockBaseUrl = `http://127.0.0.1:${llmPort}/v1`;

  await maintenance.query('CREATE DATABASE ' + dbName);
  url.pathname = '/' + dbName;
  const port = Number(process.env.TEST_PORT ?? 3001) + 92;
  const env = {
    ...process.env,
    DATABASE_URL: url.href,
    HOST: '127.0.0.1',
    PORT: String(port),
    OVC_AI_ALLOW_LOOPBACK: '1',
    AI_ENCRYPTION_KEY: 'test-ai-encryption-secret',
  };
  execFileSync(process.execPath, ['scripts/database.mjs', '--seed'], { env });
  db = new pg.Client({ connectionString: url.href });
  await db.connect();
  app = spawn(process.execPath, ['dist/server/main.js'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  app.stdout.on('data', chunk => { logs += chunk; });
  app.stderr.on('data', chunk => { logs += chunk; });
  for (let i = 0; !logs.includes('Nest application successfully started') && i < 120 && app.exitCode === null; i++) await delay(50);
  assert.match(logs, /Nest application successfully started/);

  async function call(path, expected = 200, method = 'GET', body, cookie) {
    const payload = body ?? (method === 'GET' ? undefined : {});
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    assert.equal(response.status, expected, `${method} ${path}: expected ${expected}, got ${response.status}\n${response.status === 500 ? logs : ''}`);
    return { data: await response.json(), response };
  }
  const cookieOf = result => result.response.headers.get('set-cookie').split(';')[0];

  const adminCookie = cookieOf(await call('auth/login', 200, 'POST', { email: 'admin@willowcreek.vet', password: 'demo1234' }));
  const vetCookie = cookieOf(await call('auth/login', 200, 'POST', { email: 'maya@willowcreek.vet', password: 'demo1234' }));
  const techCookie = cookieOf(await call('auth/login', 200, 'POST', { email: 'jamie@willowcreek.vet', password: 'demo1234' }));
  const receptionistCookie = cookieOf(await call('auth/login', 200, 'POST', { email: 'avery@willowcreek.vet', password: 'demo1234' }));

  const { rows: [visitAppt] } = await db.query(`
    SELECT a.id, v.id AS visit_id
    FROM scheduling.appointment a
    JOIN clinical.visit v ON (v.tenant_id, v.location_id, v.appointment_id) = (a.tenant_id, a.location_id, a.id)
    LEFT JOIN clinical.note n ON (n.tenant_id, n.location_id, n.visit_id) = (v.tenant_id, v.location_id, v.id)
    WHERE n.signed_at IS NULL
    ORDER BY a.starts_at DESC
    LIMIT 1
  `);
  assert.ok(visitAppt?.id, 'Expected an unsigned checked-in visit in seeded demo data');
  const draftPath = `appointments/${visitAppt.id}/visit/ai-drafts`;

  await t.test('graceful behavior when no BYO LLM key is configured', async () => {
    await call('integrations/ai-scribe', 403, 'GET', undefined, vetCookie);
    const { data: initial } = await call('integrations/ai-scribe', 200, 'GET', undefined, adminCookie);
    assert.equal(initial.enabled, false);
    assert.equal(initial.configured, false);
    assert.equal(initial.has_api_key, false);
    assert.equal(initial.api_key_hint, null);

    const { data: visitDrafts } = await call(draftPath, 200, 'GET', undefined, vetCookie);
    assert.equal(visitDrafts.enabled, false);
    assert.equal(visitDrafts.configured, false);
    assert.deepEqual(visitDrafts.drafts, []);

    const { data: unavailable } = await call(draftPath, 400, 'POST', { transcript: 'Mild cough for 2 days.' }, vetCookie);
    assert.match(unavailable.message, /not configured/i);

    await call('integrations/ai-scribe', 400, 'PUT', {
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o-mini',
    }, adminCookie);
  });

  await t.test('admin configures encrypted BYO key, tests connection, and key is never leaked', async () => {
    const rawSecret = 'sk-test-secret-key-9876543210';
    const { data: saved } = await call('integrations/ai-scribe', 200, 'PUT', {
      enabled: true,
      provider: 'openai_compatible',
      base_url: mockBaseUrl,
      model: 'gpt-4o-mini',
      api_key: rawSecret,
    }, adminCookie);
    assert.equal(saved.enabled, true);
    assert.equal(saved.configured, true);
    assert.equal(saved.has_api_key, true);
    assert.equal(saved.api_key_hint, 'sk-t…3210');
    assert.equal(JSON.stringify(saved).includes(rawSecret), false);

    const { rows: [stored] } = await db.query('SELECT api_key_encrypted, api_key_hint FROM integrations.ai_scribe_config');
    assert.ok(stored.api_key_encrypted.startsWith('enc:v1:'));
    assert.equal(stored.api_key_encrypted.includes(rawSecret), false);
    assert.equal(stored.api_key_hint, 'sk-t…3210');

    const { data: testResult } = await call('integrations/ai-scribe/test', 201, 'POST', {}, adminCookie);
    assert.equal(testResult.ok, true);
    assert.equal(testResult.model, 'gpt-4o-mini');
    assert.equal(llmRequests.at(-1)?.headers.authorization, `Bearer ${rawSecret}`);

    // Changing provider or base_url without supplying a new key is refused so saved keys cannot be exfiltrated
    await call('integrations/ai-scribe', 400, 'PUT', {
      enabled: true,
      provider: 'openai_compatible',
      base_url: `http://127.0.0.1:${llmPort}/other-v1`,
      model: 'gpt-4o-mini',
    }, adminCookie);
    await call('integrations/ai-scribe', 400, 'PUT', {
      enabled: true,
      provider: 'anthropic',
      base_url: mockBaseUrl,
      model: 'claude-3-5-haiku-latest',
    }, adminCookie);

    const { rows: auditRows } = await db.query("SELECT action, metadata FROM audit.event WHERE action LIKE 'integration.ai_scribe.%'");
    assert.ok(auditRows.some(r => r.action === 'integration.ai_scribe.updated'));
    assert.ok(auditRows.some(r => r.action === 'integration.ai_scribe.tested'));
    assert.equal(JSON.stringify(auditRows).includes(rawSecret), false);
  });

  await t.test('generates AI SOAP draft, blocks signing while unreviewed, supports edit+accept and audit trail', async () => {
    await call(draftPath, 403, 'POST', { transcript: 'Unauthorized test' }, receptionistCookie);

    const { data: generated } = await call(draftPath, 201, 'POST', {
      transcript: 'Owner reports mild intermittent cough for two days, eating well. Lungs clear, slight tracheal sensitivity.',
    }, techCookie);
    assert.equal(generated.status, 'pending_review');
    assert.match(generated.generated.subjective, /cough/i);
    assert.equal(generated.edited_before_accept, false);

    const { data: currentVisit } = await call(`appointments/${visitAppt.id}/visit`, 200, 'GET', undefined, vetCookie);
    const currentVersion = currentVisit.note?.version ?? 0;

    // Signing MUST be blocked while an unreviewed AI draft is pending
    const { data: blockedSign } = await call(`appointments/${visitAppt.id}/visit/note`, 409, 'PUT', {
      version: currentVersion,
      subjective: 'Draft subjective',
      objective: 'Draft objective',
      assessment: 'Draft assessment',
      plan: 'Draft plan',
      weight_kg: '12.5',
      sign: true,
    }, vetCookie);
    assert.match(blockedSign.message, /pending AI SOAP draft/i);

    // Clinician reviews and edits before accepting
    const editedSoap = {
      subjective: generated.generated.subjective + ' No vomiting or diarrhea.',
      objective: generated.generated.objective,
      assessment: generated.generated.assessment,
      plan: generated.generated.plan,
    };
    // Stale expected_note_version is rejected with 409 so concurrent chart edits are never overwritten
    await call(`${draftPath}/${generated.id}/accept`, 409, 'POST', {
      ...editedSoap,
      expected_note_version: currentVersion + 99,
    }, vetCookie);

    const { data: accepted } = await call(`${draftPath}/${generated.id}/accept`, 201, 'POST', {
      ...editedSoap,
      expected_note_version: currentVersion,
    }, vetCookie);
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.edited_before_accept, true);
    assert.ok(accepted.reviewed_at);

    // Accepting the same draft twice is rejected
    await call(`${draftPath}/${generated.id}/accept`, 409, 'POST', editedSoap, vetCookie);

    // Reviewed text is persisted atomically into clinical.note on accept even without a separate PUT
    const { data: visitAfterAccept } = await call(`appointments/${visitAppt.id}/visit`, 200, 'GET', undefined, vetCookie);
    assert.equal(visitAfterAccept.note?.subjective, editedSoap.subjective);
    assert.equal(visitAfterAccept.note?.plan, editedSoap.plan);
    const versionAfterAccept = visitAfterAccept.note?.version ?? 0;
    assert.ok(versionAfterAccept > currentVersion);

    // Now signing succeeds
    const { data: signed } = await call(`appointments/${visitAppt.id}/visit/note`, 200, 'PUT', {
      version: versionAfterAccept,
      ...editedSoap,
      weight_kg: '12.5',
      sign: true,
    }, vetCookie);
    assert.ok(signed.signed_at);

    // Generating a new AI draft on a signed note is rejected
    await call(draftPath, 409, 'POST', { transcript: 'Cannot draft on signed note' }, vetCookie);

    const { rows: events } = await db.query(
      `SELECT action, outcome, metadata FROM audit.event WHERE subject_id = $1 ORDER BY occurred_at ASC`,
      [visitAppt.visit_id],
    );
    const actions = events.map(e => e.action);
    assert.ok(actions.includes('clinical.ai_draft.generated'));
    assert.ok(actions.includes('clinical.ai_draft.accepted'));
    assert.ok(actions.includes('note.signed'));
    const acceptedEvent = events.find(e => e.action === 'clinical.ai_draft.accepted');
    assert.equal(acceptedEvent.metadata.edited_before_accept, true);
  });

  await t.test('supports Anthropic provider format, discard flow, and graceful provider failures', async () => {
    // Find another unsigned checked-in visit (or check in a booked appointment)
    let { rows: [other] } = await db.query(`
      SELECT a.id, v.id AS visit_id
      FROM scheduling.appointment a
      JOIN clinical.visit v ON (v.tenant_id, v.location_id, v.appointment_id) = (a.tenant_id, a.location_id, a.id)
      LEFT JOIN clinical.note n ON (n.tenant_id, n.location_id, n.visit_id) = (v.tenant_id, v.location_id, v.id)
      WHERE n.signed_at IS NULL
      LIMIT 1
    `);
    if (!other) {
      const { rows: [booked] } = await db.query(`SELECT id, version FROM scheduling.appointment WHERE status IN ('booked','confirmed') LIMIT 1`);
      assert.ok(booked?.id);
      await call(`appointments/${booked.id}/status`, 200, 'PATCH', { status: 'checked_in', version: booked.version }, receptionistCookie);
      const { rows: [v] } = await db.query(`SELECT id AS visit_id FROM clinical.visit WHERE appointment_id = $1`, [booked.id]);
      other = { id: booked.id, visit_id: v.visit_id };
    }
    const otherPath = `appointments/${other.id}/visit/ai-drafts`;

    // Switch to Anthropic provider
    await call('integrations/ai-scribe', 200, 'PUT', {
      enabled: true,
      provider: 'anthropic',
      base_url: mockBaseUrl,
      model: 'claude-3-5-haiku-latest',
      api_key: 'sk-ant-test-key-123456',
    }, adminCookie);

    const { data: anthDraft } = await call(otherPath, 201, 'POST', {
      transcript: 'Itchy ears for three days, mild bilateral erythema.',
    }, vetCookie);
    assert.equal(anthDraft.provider, 'anthropic');
    assert.match(anthDraft.generated.assessment, /otitis externa/i);
    assert.equal(llmRequests.at(-1)?.headers['x-api-key'], 'sk-ant-test-key-123456');

    const { data: discarded } = await call(`${otherPath}/${anthDraft.id}/discard`, 201, 'POST', {}, vetCookie);
    assert.equal(discarded.status, 'discarded');

    // Provider error -> 502 and failure audit event
    llmMode = 'error_500';
    await call(otherPath, 502, 'POST', { transcript: 'Should fail cleanly' }, vetCookie);
    llmMode = 'bad_json';
    await call(otherPath, 502, 'POST', { transcript: 'Should fail on invalid JSON' }, vetCookie);
    llmMode = 'openai_ok';

    const { rows: failEvents } = await db.query(
      `SELECT action, outcome FROM audit.event WHERE subject_id = $1 AND action IN ('clinical.ai_draft.discarded', 'clinical.ai_draft.failed')`,
      [other.visit_id],
    );
    assert.ok(failEvents.some(e => e.action === 'clinical.ai_draft.discarded' && e.outcome === 'success'));
    assert.ok(failEvents.some(e => e.action === 'clinical.ai_draft.failed' && e.outcome === 'failure'));

    // Removing the saved key disables AI drafting cleanly
    const { data: cleared } = await call('integrations/ai-scribe', 200, 'PUT', {
      enabled: false,
      provider: 'anthropic',
      model: 'claude-3-5-haiku-latest',
      clear_api_key: true,
    }, adminCookie);
    assert.equal(cleared.enabled, false);
    assert.equal(cleared.has_api_key, false);
    assert.equal(cleared.api_key_hint, null);
    await call(otherPath, 400, 'POST', { transcript: 'No key now' }, vetCookie);
  });
});
