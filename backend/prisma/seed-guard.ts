// Guard for every seed script (pre-production audit #45).
//
// The seeds upsert demo catalogue data: they re-activate archived products,
// reset gift stock, add demo products with certification claims and create an
// admin. Pointed at production by a stale .env on a dev machine, that silently
// rewrites the live shop. So a seed runs freely only against a database on this
// machine; any other host must be named explicitly in SEED_CONFIRM_HOST, which
// means typing the very host you are about to change.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function assertSeedTarget(script: string, connectionString: string | undefined): { host: string; local: boolean } {
    if (!connectionString) throw new Error(`${script}: no database URL is set (DIRECT_URL / DATABASE_URL).`);
    let host: string;
    try {
        host = new URL(connectionString).hostname;
    } catch {
        throw new Error(`${script}: the database URL is not a valid URL.`);
    }
    const local = LOCAL_HOSTS.has(host);
    if (local) return { host, local };

    const confirmed = (process.env.SEED_CONFIRM_HOST ?? '').trim().toLowerCase();
    if (confirmed !== host.toLowerCase()) {
        throw new Error(
            `${script} refuses to write to the remote database at ${host}. Seeds overwrite catalogue data ` +
            '(re-activate archived products, reset gift stock, add demo products). If this really is the database ' +
            `you mean to seed, run it again with SEED_CONFIRM_HOST=${host}.`,
        );
    }
    console.warn(`⚠ ${script}: seeding the remote database at ${host} (confirmed by SEED_CONFIRM_HOST).`);
    return { host, local };
}
