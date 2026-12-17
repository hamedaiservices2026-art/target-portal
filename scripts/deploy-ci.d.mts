export function patchDatabaseId(wranglerJsoncText: string, databaseId: string): string;
export function parseDatabaseList(stdout: string): Array<{ uuid?: string; id?: string; name?: string }>;
export function findDatabaseId(list: Array<{ uuid?: string; id?: string; name?: string }>): string | undefined;
export function parseCopies(raw: string | undefined): { worker: string; db: string; name: string; domain?: string }[];
export function copyConfig(wranglerJsoncText: string, worker: string, dbName: string, dbId: string, domain?: string): string;
export function splitLongInserts(sql: string, max?: number, part?: number): string;
