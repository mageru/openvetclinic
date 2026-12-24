import { database, defineRailway, github, project, service } from 'railway/iac';

export default defineRailway(() => {
  const postgres = database('Postgres', 'postgres', {
    image: 'ghcr.io/railwayapp-templates/postgres-ssl:17',
    defaultMountPath: '/var/lib/postgresql/data',
  });
  const source = github('openvetclinic/openvetclinic', { branch: 'main' });

  const web = service('web', {
    source,
    build: { builder: 'DOCKERFILE' },
    healthcheck: '/',
    healthcheckTimeout: 300,
    env: {
      DATABASE_URL: postgres.env.DATABASE_URL,
    },
  });

  const demoReset = service('demo-reset', {
    source,
    build: { builder: 'DOCKERFILE' },
    start: 'npm run demo:reset',
    deploy: {
      cronSchedule: '0 8 * * *',
      restartPolicyType: 'NEVER',
    },
    env: {
      DATABASE_URL: postgres.env.DATABASE_URL,
      ALLOW_DEMO_RESET: 'true',
    },
  });

  return project('openvetclinic-demo', { resources: [postgres, web, demoReset] });
});
