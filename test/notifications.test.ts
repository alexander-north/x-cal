import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { System, BASE, DAY, event } from './helpers/system';
import { maintainChannels, receiveNotification, pollInterval, notificationAddress, PUSH_FALLBACK_MS } from '../src/sync/notifications';
import { RunContext } from '../src/sync/runtime';
import { getSyncHealth } from '../src/sync/health';
import worker from '../src/index';
import type { AccountRow } from '../src/types';
vi.mock('../src/google/auth', () => ({ getValidAccessToken: async (a: any) => a.id }));
const address='https://xcal.test/notifications/google';
let s:System;
let watches:Array<{id:string;token:string;expiration:number;resource:string}>;
let earlySync:boolean;
let watchFailure:boolean;
beforeEach(async()=>{
  vi.useFakeTimers();vi.setSystemTime(BASE);s=new System();watches=[];earlySync=true;watchFailure=false;
  await s.accounts(['a','b']);
  for(let i=0;i<6;i++){s.advance();await s.tick();}
  s.env.GOOGLE_NOTIFICATION_URL=address;
  vi.stubGlobal('fetch',async(input:any,init:any={})=>{
    if(String(input).endsWith('/watch')){
      const body=JSON.parse(init.body);const w={...body,resource:`resource-${body.id}`};watches.push(w);
      if(watchFailure)return Response.json({error:'unavailable'},{status:503});
      if(earlySync)await receiveNotification(notification(w,'sync'),s.env);
      return Response.json({id:w.id,resourceId:w.resource,expiration:String(w.expiration)});
    }
    return s.fetch(input,init);
  });
});
afterEach(()=>{s.close();vi.unstubAllGlobals();vi.useRealTimers();});
function notification(w:typeof watches[number],state='exists',extra:Record<string,string>={}){
  return new Request(address,{method:'POST',headers:{'X-Goog-Channel-ID':w.id,'X-Goog-Channel-Token':w.token,'X-Goog-Resource-ID':w.resource,'X-Goog-Resource-State':state,...extra}});
}
function account(id='a'){return s.sql.prepare('SELECT * FROM accounts WHERE id=?').get(id) as unknown as AccountRow;}
async function register(){
  s.resetBudget();const ctx=new RunContext(s.env);await ctx.acquire();
  try{await maintainChannels(ctx,s.sql.prepare('SELECT * FROM accounts ORDER BY id').all() as unknown as AccountRow[]);}finally{await ctx.release();}
}

it('handles initial sync before watch response without trusting an unconfirmed registration',async()=>{
  await register();
  expect(watches).toHaveLength(1);
  expect(pollInterval(s.env,account())).toBe(PUSH_FALLBACK_MS);
  const row=s.sql.prepare('SELECT * FROM calendar_channels').get()!;
  expect(row.token_hash).not.toBe(watches[0].token);expect(row.resource_id).toBe(watches[0].resource);
  earlySync=false;await register();
  expect(pollInterval(s.env,account('b'))).toBe(180000);
  s.resetBudget();await receiveNotification(notification(watches[1],'sync'),s.env);
  expect(pollInterval(s.env,account('b'))).toBe(PUSH_FALLBACK_MS);
});

it('authenticates public callbacks and coalesces duplicates without any Google calls',async()=>{
  await register();const w=watches[0];
  s.sql.exec('UPDATE accounts SET next_poll=9999999999999');s.resetBudget();
  for(const extra of [{'X-Goog-Channel-Token':'0'.repeat(64)},{'X-Goog-Resource-ID':'wrong'},{'X-Goog-Channel-ID':crypto.randomUUID()}])
    await worker.fetch(notification(w,'exists',extra),s.env);
  expect(account().notification_seq).toBe(0);expect(s.requests).toHaveLength(0);
  await worker.fetch(notification(w),s.env);await worker.fetch(notification(w),s.env);
  expect(account().notification_seq).toBe(2);
  expect(account().next_poll).toBe(Date.now()+10000);expect(s.requests).toHaveLength(0);
  const privateRoute=await worker.fetch(new Request('https://xcal.test/accounts/a/delete',{method:'POST'}),s.env);
  expect(privateRoute.status).toBe(503); // Access unconfigured fails closed
});

it('preserves notifications received after a delta listing began',async()=>{
  await register();const w=watches[0];
  await s.sync('a'); // establish ordinary delta and consume registration poll
  s.afterList=async()=>{
    s.afterList=null;
    s.set('a',event({id:'during-scan'}));
    await receiveNotification(notification(w),s.env);
  };
  await s.sync('a');
  expect(account().next_poll).toBeLessThanOrEqual(Date.now()+10000);
  s.advance(10000);await s.sync('a');
  expect(s.sql.prepare("SELECT id FROM events WHERE google_event_id='during-scan'").get()).toBeTruthy();
  expect(account().next_poll).toBe(Date.now()+PUSH_FALLBACK_MS);
});

it('keeps a pending notification through a paginated full scan',async()=>{
  await register();const w=watches[0];
  for(let i=0;i<5;i++)s.set('a',event({id:`source-${i}`}));
  s.pageSize=1;
  s.afterList=async()=>{s.afterList=null;await receiveNotification(notification(w),s.env);};
  await s.sync('a',true);
  expect(account().scan_state).toBeTruthy();
  for(let i=0;i<5&&account().scan_state;i++){s.advance();await s.sync('a');}
  expect(account().scan_state).toBeNull();
  expect(account().next_poll).toBeLessThanOrEqual(Date.now()+10000);
});

it('falls back after expiry, registration failures or disabling push',async()=>{
  watchFailure=true;await register();
  expect(pollInterval(s.env,account())).toBe(180000);
  expect(account().watch_error).toContain('503');
  watchFailure=false;s.advance(15*60000);await register();
  expect(pollInterval(s.env,account())).toBe(PUSH_FALLBACK_MS);
  s.env.GOOGLE_NOTIFICATION_URL=undefined;
  expect(pollInterval(s.env,account())).toBe(180000);
  expect((await receiveNotification(notification(watches[1]),s.env)).status).toBe(404);
  s.env.GOOGLE_NOTIFICATION_URL=address;s.advance(DAY+1);
  expect(pollInterval(s.env,account())).toBe(180000);
  s.resetBudget();const seq=account().notification_seq;
  await receiveNotification(notification(watches[1]),s.env);
  expect(account().notification_seq).toBe(seq);
});

it('renews with overlap and stops accepting callbacks after account removal',async()=>{
  await register();const first=watches[0];s.advance(DAY-30*60000);
  await register();expect(watches).toHaveLength(2);expect(watches[1].id).not.toBe(first.id);
  s.resetBudget();await receiveNotification(notification(first),s.env);await receiveNotification(notification(watches[1]),s.env);
  expect(account().notification_seq).toBe(2);
  s.sql.exec("DELETE FROM sync_jobs WHERE account_id='a'; DELETE FROM accounts WHERE id='a'");
  expect(s.sql.prepare("SELECT count(*) AS n FROM calendar_channels WHERE account_id='a'").get()?.n).toBe(0);
  s.resetBudget();await receiveNotification(notification(first),s.env);
  expect(account()).toBeUndefined();
});

it('reduces quiet source polls while keeping fallback and horizon checks',async()=>{
  s.env.GOOGLE_NOTIFICATION_URL=undefined;
  let ordinary=0;
  for(let i=0;i<60;i++){s.advance();await s.tick();ordinary+=s.requests.filter(r=>r.url.searchParams.has('syncToken')).length;}
  s.env.GOOGLE_NOTIFICATION_URL=address;await register();await register();
  let pushed=0;
  for(let i=0;i<60;i++){s.advance();await s.tick();pushed+=s.requests.filter(r=>r.url.searchParams.has('syncToken')).length;}
  expect(ordinary).toBeGreaterThanOrEqual(38);expect(pushed).toBeLessThanOrEqual(10);
  s.resetBudget();expect((await getSyncHealth(s.env)).ok).toBe(true);
});

it('accepts only explicit HTTPS webhook configuration',()=>{
  for(const url of ['http://xcal.test/notifications/google','https://xcal.test/admin','https://user:pass@xcal.test/notifications/google','https://xcal.test/notifications/google?secret=x']){
    s.env.GOOGLE_NOTIFICATION_URL=url;expect(notificationAddress(s.env)).toBeNull();
  }
});

it('renews channels and maintains the rolling 90-day horizon over two quiet days', async () => {
  await register(); await register();
  const initialFullScan = account().last_full_sync;
  for (let minute = 0; minute < 2 * 24 * 60; minute++) {
    s.advance(); await s.tick();
    if (minute % 60 === 0) {
      s.resetBudget();
      expect((await getSyncHealth(s.env)).ok).toBe(true);
      expect(account().covered_until).toBeGreaterThanOrEqual(Date.now() + 90 * DAY);
    }
  }
  expect(account().last_full_sync).not.toBe(initialFullScan);
  expect(watches.length).toBeGreaterThanOrEqual(6);
  expect(pollInterval(s.env, account())).toBe(PUSH_FALLBACK_MS);
}, 30000);
