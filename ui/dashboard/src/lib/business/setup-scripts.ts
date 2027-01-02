// The read-only account a source needs, as a script to run there (Can, 25 Dec
// 2026: "create a read-only account with our script"). One per source we
// have; each grants reading and nothing else. The names are suggestions the
// reader can change before running it.

export interface ScriptContext {
  /** The public half of the key pair we made, for sources that sign in with one. */
  publicKey?: string;
  /** What the reader has typed so far, where the script can use it. */
  database?: string;
  schema?: string;
  /** Snowflake's compute warehouse, which the role needs to run a query. */
  warehouse?: string;
}

export interface SetupScript {
  /** Where to run it, in the reader's words: "Run this in Snowflake". */
  where: string;
  language: 'sql' | 'shell' | 'steps';
  text: string;
  /** One sentence under the script. */
  note: string;
}

const or = (v: string | undefined, fallback: string) => (v && v.trim() ? v.trim() : fallback);

export function setupScript(provider: string, name: string, ctx: ScriptContext = {}): SetupScript | null {
  const db = or(ctx.database, 'analytics');
  const schema = or(ctx.schema, 'public');
  const wh = or(ctx.warehouse, 'COMPUTE_WH');
  switch (provider) {
    case 'snowflake':
      return {
        where: `Run this in ${name}`,
        language: 'sql',
        text: [
          'CREATE ROLE decisionbox_read;',
          `GRANT USAGE ON WAREHOUSE ${wh} TO ROLE decisionbox_read;`,
          `GRANT USAGE ON DATABASE ${db} TO ROLE decisionbox_read;`,
          `GRANT USAGE ON ALL SCHEMAS IN DATABASE ${db} TO ROLE decisionbox_read;`,
          `GRANT SELECT ON ALL TABLES IN DATABASE ${db} TO ROLE decisionbox_read;`,
          `GRANT SELECT ON FUTURE TABLES IN DATABASE ${db} TO ROLE decisionbox_read;`,
          'CREATE USER decisionbox',
          '  DEFAULT_ROLE = decisionbox_read',
          `  RSA_PUBLIC_KEY = '${ctx.publicKey ?? '<public key>'}';`,
          'GRANT ROLE decisionbox_read TO USER decisionbox;',
        ].join('\n'),
        note: 'It gives read access only. There is no password to share: DecisionBox signs in with its own key.',
      };
    case 'redshift':
      return {
        where: `Run this in ${name}`,
        language: 'sql',
        text: [
          "CREATE USER decisionbox PASSWORD '<a strong password>';",
          `GRANT USAGE ON SCHEMA ${schema} TO decisionbox;`,
          `GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO decisionbox;`,
          `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT ON TABLES TO decisionbox;`,
        ].join('\n'),
        note: 'It gives read access only. Use this user below.',
      };
    case 'postgres':
      return {
        where: `Run this in ${name}`,
        language: 'sql',
        text: [
          "CREATE ROLE decisionbox LOGIN PASSWORD '<a strong password>';",
          `GRANT CONNECT ON DATABASE ${db} TO decisionbox;`,
          `GRANT USAGE ON SCHEMA ${schema} TO decisionbox;`,
          `GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO decisionbox;`,
          `ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT ON TABLES TO decisionbox;`,
        ].join('\n'),
        note: 'It gives read access only. Use this user below.',
      };
    case 'mssql':
      return {
        where: `Run this in ${name}`,
        language: 'sql',
        text: [
          "CREATE LOGIN decisionbox WITH PASSWORD = '<a strong password>';",
          `USE ${db};`,
          'CREATE USER decisionbox FOR LOGIN decisionbox;',
          "ALTER ROLE db_datareader ADD MEMBER decisionbox;",
        ].join('\n'),
        note: 'db_datareader can read every table and change none.',
      };
    case 'oracle':
      return {
        where: `Run this in ${name}`,
        language: 'sql',
        text: [
          "CREATE USER decisionbox IDENTIFIED BY \"<a strong password>\";",
          'GRANT CREATE SESSION TO decisionbox;',
          `-- For each table DecisionBox may read, in the schema ${schema.toUpperCase()}:`,
          `GRANT SELECT ON ${schema.toUpperCase()}.<table> TO decisionbox;`,
        ].join('\n'),
        note: 'It gives read access only, table by table.',
      };
    case 'hana':
      return {
        where: `Run this in ${name}`,
        language: 'sql',
        text: [
          "CREATE USER DECISIONBOX PASSWORD \"<a strong password>\" NO FORCE_FIRST_PASSWORD_CHANGE;",
          `GRANT SELECT ON SCHEMA ${schema.toUpperCase()} TO DECISIONBOX;`,
        ].join('\n'),
        note: 'It gives read access to the schema only.',
      };
    case 'databricks':
      return {
        where: `Run this in ${name}`,
        language: 'sql',
        text: [
          '-- For a service principal named decisionbox:',
          `GRANT USE CATALOG ON CATALOG ${db} TO \`decisionbox\`;`,
          `GRANT USE SCHEMA ON SCHEMA ${db}.${schema} TO \`decisionbox\`;`,
          `GRANT SELECT ON SCHEMA ${db}.${schema} TO \`decisionbox\`;`,
        ].join('\n'),
        note: 'It gives read access only. Give the service principal "Can use" on the SQL warehouse too.',
      };
    case 'bigquery':
      return {
        where: 'Run this with the gcloud command line',
        language: 'shell',
        text: [
          'gcloud iam service-accounts create decisionbox --display-name="DecisionBox (read-only)"',
          'gcloud projects add-iam-policy-binding <project> \\',
          '  --member="serviceAccount:decisionbox@<project>.iam.gserviceaccount.com" --role="roles/bigquery.dataViewer"',
          'gcloud projects add-iam-policy-binding <project> \\',
          '  --member="serviceAccount:decisionbox@<project>.iam.gserviceaccount.com" --role="roles/bigquery.jobUser"',
          'gcloud iam service-accounts keys create decisionbox.json \\',
          '  --iam-account=decisionbox@<project>.iam.gserviceaccount.com',
        ].join('\n'),
        note: 'Data Viewer reads tables and changes none; Job User runs the queries. Paste decisionbox.json below.',
      };
    case 'qlik':
      return {
        where: `In ${name}`,
        language: 'steps',
        text: [
          '1. Make a user with read access to the app, for example "decisionbox".',
          '2. Signed in as that user, create an API key: Profile settings, API keys, Generate new key.',
          '3. Paste the key and the app below.',
        ].join('\n'),
        note: 'DecisionBox only reads the app. It never changes it.',
      };
    default:
      return null;
  }
}
