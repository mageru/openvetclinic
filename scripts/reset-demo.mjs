if (process.env.ALLOW_DEMO_RESET !== 'true') {
  console.error('Refusing to reset demo data: set ALLOW_DEMO_RESET=true for a disposable demo database only.');
  process.exit(1);
}

const { runDatabase } = await import('./database.mjs');

await runDatabase({
  seed: true,
  async beforeMigrate(client) {
    await client.query(`
      DROP SCHEMA IF EXISTS audit, billing, boarding, clinical, compliance, grooming, identity,
        inpatient, integrations, inventory, ops, portal, registry, reporting, scheduling CASCADE;
      DROP TABLE IF EXISTS public.schema_migration;
    `);
  },
});
console.log('Demo database reset complete.');
