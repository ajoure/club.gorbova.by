import { readFile, writeFile } from 'node:fs/promises';
const root = new URL('../supabase/functions/', import.meta.url);
const source = await readFile(new URL('email-mass-broadcast/unsubscribePolicy.ts', root));
const target = new URL('handle-email-unsubscribe/unsubscribePolicy.ts', root);
// Managed function packages omit sibling folders. Maintain one canonical source.
if (process.argv.includes('--check')) {
  if (!source.equals(await readFile(target))) throw Error('SMTP unsubscribe policy package drift');
} else await writeFile(target, source);
console.log('SMTP unsubscribe isolated policies match');
