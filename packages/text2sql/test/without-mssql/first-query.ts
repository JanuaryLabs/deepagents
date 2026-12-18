import { MssqlDataSource } from '@zukhruf/sql/mssql';

await using source = new MssqlDataSource({ server: 'localhost' });
await source.query('SELECT 1', {});
