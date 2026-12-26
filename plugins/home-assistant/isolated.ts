import { websocket, repairsWait } from './websocket.ts';
export { createSession } from './websocket.ts';

export default function handle(_: unknown, args: { action: string; origin: string; profiles: { location_name?: string }[] }) {
  if (args.action === 'describe') return { name: 'Home Assistant' };
  if (args.action === 'operations') return [...websocket.operations, repairsWait];
  if (args.action !== 'account') throw Error('Unsupported request');
  const host = new URL(args.origin).host;
  const name = args.profiles[0].location_name;
  return { account: { id: host, label: name ? name + ' (' + host + ')' : host } };
}
