// L8 (hardening bazy): tworzy osobne konto bazy dla aplikacji - zasada najmniejszych uprawnień
// (CIS PostgreSQL Benchmark / STIG: aplikacja nie powinna łączyć się kontem administratora).
//
// Uruchamiane JEDNORAZOWO wewnątrz kontenera w Azure (tylko stamtąd jest dostęp do prywatnej bazy):
//   az containerapp exec -g rg-helpdesk -n ca-helpdesk --command "node scripts/create-app-user.js"
// Skrypt łączy się obecnym kontem administratora (DATABASE_URL), tworzy konto "helpdesk_app"
// z losowym hasłem i wypisuje NOWY adres połączenia, który trzeba wpisać do sekretu database-url.
//
// Konto helpdesk_app:
//  - nie jest administratorem serwera (NOSUPERUSER, NOCREATEDB, NOCREATEROLE),
//  - ma dostęp tylko do bazy aplikacji i jest właścicielem tylko jej tabel,
//  - ma limit 20 jednoczesnych połączeń.
require('dotenv').config({ quiet: true });
const crypto = require('crypto');
const { Client } = require('pg');

const APP_USER = 'helpdesk_app';

async function main() {
    const url = new URL(process.env.DATABASE_URL);
    const dbName = decodeURIComponent(url.pathname.slice(1));
    const admin = decodeURIComponent(url.username);
    if (admin === APP_USER) throw new Error('DATABASE_URL już używa konta helpdesk_app - nic do zrobienia.');

    const client = new Client({
        connectionString: process.env.DATABASE_URL,
        ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: true } : false,
    });
    await client.connect();
    const password = crypto.randomBytes(24).toString('base64url'); // 32 losowe znaki
    const role = client.escapeIdentifier(APP_USER);
    const db = client.escapeIdentifier(dbName);

    try {
        await client.query('BEGIN');
        const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [APP_USER]);
        const pw = client.escapeLiteral(password);
        if (exists.rowCount) {
            // ponowne uruchomienie = tylko nowe hasło (rotacja)
            await client.query(`ALTER ROLE ${role} WITH LOGIN CONNECTION LIMIT 20 PASSWORD ${pw}`);
        } else {
            await client.query(`CREATE ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 20 PASSWORD ${pw}`);
        }

        // administrator musi móc "przekazać" tabele nowemu właścicielowi
        await client.query(`GRANT ${role} TO ${client.escapeIdentifier(admin)}`).catch(() => {});

        // dostęp tylko do bazy aplikacji
        await client.query(`GRANT CONNECT ON DATABASE ${db} TO ${client.escapeIdentifier(admin)}`);
        await client.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
        await client.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${db} TO ${role}`);
        await client.query(`REVOKE CREATE ON SCHEMA public FROM PUBLIC`);
        await client.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${role}`);

        // tabele aplikacji przechodzą na konto aplikacji (init-db.js przy starcie dodaje kolumny/indeksy)
        const tables = await client.query(
            "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('users','tickets','comments','session','auth_events')"
        );
        for (const { tablename } of tables.rows) {
            await client.query(`ALTER TABLE public.${client.escapeIdentifier(tablename)} OWNER TO ${role}`);
        }
        await client.query('COMMIT');
        console.log(`Konto ${APP_USER} gotowe. Przeniesione tabele: ${tables.rows.map((r) => r.tablename).join(', ')}`);
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        await client.end();
    }

    url.username = APP_USER;
    url.password = password;
    console.log('\nNOWY adres bazy (wpisz go do sekretu database-url, NIE zapisuj nigdzie indziej):\n');
    console.log(url.toString());
}

main().catch((err) => {
    console.error('Błąd:', err.message);
    process.exit(1);
});
