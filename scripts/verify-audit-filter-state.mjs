import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import vm from 'node:vm';

const root = process.argv[2];
assert(root, 'Usage: node verify-audit-filter-state.mjs CHROMIUM_SRC');
const source = await readFile(join(root, 'chrome/browser/resources/hrenovium_sites/worker.js'), 'utf8');
const manifest = JSON.parse(await readFile(join(root, 'chrome/browser/resources/hrenovium_sites/manifest.json'), 'utf8'));
assert.match(manifest.version, /^\d+(?:\.\d+){1,3}$/);
const lists = ['https://lists.example.test/a', 'https://lists.example.test/b'];
const state = {blockAds: true, stripTracking: false, filterSubscriptionUrls: lists};
const replies = new Map([
  [lists[0], '||ads.example.test^\n@@||allowed.example.test^\n||ignore.example.test^$script'],
  [lists[1], '||cross.example.test^$third-party'],
]);
let installedRules = [];
const registered=new Map();
const alarms=new Map();
const alarmListeners=[];
let requestCount = 0;
let observeResponse;
const messages = [];
const chrome = {
  alarms: {onAlarm:{addListener(cb){alarmListeners.push(cb);}},create:async(n,v)=>alarms.set(n,v),clear:async n=>alarms.delete(n)},
  history: {onVisitRemoved: {addListener() {}}},
  webRequest: {onCompleted: {addListener(callback) { observeResponse = callback; }}},
  contextMenus: {onClicked: {addListener() {}}},
  tabs: {onDetached: {addListener() {}}, onRemoved: {addListener() {}}, onUpdated: {addListener() {}}},
  storage: {
    session: {getKeys: async () => [], get: async () => ({})},
    local: {
      get: async defaults => ({...defaults, ...structuredClone(state)}),
      set: async changed => Object.assign(state, structuredClone(changed)),
    },
    onChanged: {addListener() {}},
  },
  declarativeNetRequest: {
    getDynamicRules: async () => installedRules,
    updateDynamicRules: async ({addRules}) => { installedRules = structuredClone(addRules); },
  },
  scripting: {
    getRegisteredContentScripts: async ({ids}) => ids.map(id=>registered.get(id)).filter(Boolean),
    registerContentScripts: async ([script]) => { registered.set(script.id,script); },
    updateContentScripts: async ([script]) => { registered.set(script.id,script); },
    unregisterContentScripts: async ({ids}) => { for(const id of ids)registered.delete(id); },
  },
  runtime: {
    getManifest: () => structuredClone(manifest),
    onConnect: {addListener() {}},
    getURL: path => new URL(path, 'chrome-extension://test/').href,
    onInstalled: {addListener() {}}, onStartup: {addListener() {}},
    onMessage: {addListener(callback) { messages.push(callback); }},
  },
};
const fetch = async (url, options) => {
  if(String(url)==='chrome-extension://test/ad_domains.txt'){
    const data=await readFile(join(root,'chrome/browser/resources/hrenovium_sites/ad_domains.txt'),'utf8');
    return {ok:true,text:async()=>data};
  }
  ++requestCount;
  assert.equal(options.credentials, 'omit');
  assert(replies.has(String(url)), 'unexpected network URL ' + url);
  const body = replies.get(String(url));
  if(typeof body==='string')return new Response(body);
  return body === undefined ? {ok: false, status: 503} : {
    ok: true, text: async () => body, json: async () => body,
  };
};
const context = vm.createContext({chrome, fetch, console, URL, AbortSignal,
                                  crypto: webcrypto, TextEncoder, Blob});
const assets=join(root,'chrome/browser/resources/hrenovium_sites');
const scripts=new Map();
for(const file of ['filter_updates.js','deferred_tabs.js','local_library.js','file_rules.js','auto_clean.js']){
  if(source.includes("'"+file+"'"))scripts.set(file,await readFile(join(assets,file),'utf8'));
}
context.importScripts=(...files)=>{
  for(const file of files){
    assert(scripts.has(file),'Unexpected site service script '+file);
    vm.runInContext(scripts.get(file),context,{filename:file});
  }
};
vm.runInContext(source, context);
const evaluate = code => vm.runInContext(code, context);
const refresh = () => evaluate('refreshSubscriptions()');
const rule = id => installedRules.find(item => item.id === id);
const [first, concurrent] = await Promise.all([refresh(), refresh()]);
assert(first.ok && concurrent.ok);
assert.equal(requestCount, 2);
assert.equal(first.skipped, 1);
assert.deepEqual(rule(100).condition.requestDomains, ['ads.example.test']);
assert.deepEqual(rule(101).condition.requestDomains, ['cross.example.test']);
assert.equal(rule(101).condition.domainType, 'thirdParty');
assert.deepEqual(rule(102).condition.requestDomains, ['allowed.example.test']);
assert.equal(rule(102).action.type, 'allow');
assert(rule(102).priority > rule(100).priority);
assert(rule(200).condition.requestDomains.includes('ad.mail.ru'));
assert.equal(state.filterRevision, manifest.version, 'persist the installed filter revision after applying rules');
const datasets=installedRules.filter(rule=>rule.id>=1000);
assert(datasets.every(r=>r.condition.domainType==='thirdParty' && !r.condition.resourceTypes.includes('main_frame')));
assert(datasets.flatMap(r=>r.condition.requestDomains).length>60000);
assert(datasets.flatMap(r=>r.condition.requestDomains).includes('trafficjunky.net'));
state.adExceptSites=['example.test'];
await evaluate('updateFilter()');
assert(installedRules.filter(r=>r.action.type==='block').every(r=>r.condition.excludedTopDomains?.includes('example.test')));
state.adExceptSites=[];
replies.set(lists[0], 'fresh.example.test');
replies.set(lists[1], undefined);
assert.equal((await refresh()).ok, false);
assert.deepEqual(rule(100).condition.requestDomains, ['fresh.example.test']);
assert.deepEqual(rule(101).condition.requestDomains, ['cross.example.test']);
if(alarmListeners.length) {
  assert.equal(alarms.size,0);
  state.autoFilterUpdates=true;
  state.lastSubscriptionAttempt=0;
  replies.set(lists[1], '||more.example.test^$third-party');
  await evaluate('scheduleLists()');
  assert.equal(alarms.size,1);
  const fired={name:[...alarms.keys()][0]};
  for(const listen of alarmListeners)await listen(fired);
  assert.deepEqual(rule(101).condition.requestDomains,['more.example.test']);
  assert([...alarms.values()][0].when-Date.now()>86000000);
  state.autoFilterUpdates=false;
  await evaluate('scheduleLists()');
  assert.equal(alarms.size,0);
  replies.delete(lists[1]);
  console.log('PASS opted-in alarm, update applied and disabled');
}
const previousCache=structuredClone(state.subscriptionCache);
const previousAggregate=state.cachedSubscriptionRules;
const replaceRules=chrome.declarativeNetRequest.updateDynamicRules;
const persist=chrome.storage.local.set;
let rejectNext=false;
chrome.declarativeNetRequest.updateDynamicRules=async change=>{
  if (rejectNext) {rejectNext=false;throw Error('Rejected test rules');}
  await replaceRules(change);
};
chrome.storage.local.set=async fields=>{
  if(fields.cachedSubscriptionRules?.includes('storage.test'))throw Error('No storage space');
  await persist(fields);
};
for(const [domain,ruleFailure] of [['reject.example.test',true],['reject.storage.test',false]]){
  rejectNext=ruleFailure;
  const candidate={subscriptionCache:{[lists[0]]:domain},cachedSubscriptionRules:domain};
  await assert.rejects(evaluate('updateFilter('+JSON.stringify(candidate)+')'),ruleFailure?/Rejected test rules/:/No storage space/);
  assert.deepEqual(state.subscriptionCache,previousCache);
  assert.equal(state.cachedSubscriptionRules,previousAggregate);
  assert.deepEqual(rule(100).condition.requestDomains,['fresh.example.test']);
}
chrome.declarativeNetRequest.updateDynamicRules=replaceRules;
chrome.storage.local.set=persist;
state.filterSubscriptionUrls=[lists[0]];
await evaluate('pruneSubscriptions()');
assert.deepEqual(Object.keys(state.subscriptionCache),[lists[0]]);
assert.equal(rule(101),undefined);
assert.deepEqual(rule(100).condition.requestDomains,['fresh.example.test']);
state.filterSubscriptionUrls=[];
await evaluate('pruneSubscriptions()');
assert.equal(rule(100),undefined);
assert.equal(state.cachedSubscriptionRules,'');
assert.deepEqual(state.subscriptionCache,{});
state.filterSubscriptionUrls=lists;
console.log('PASS rejected rules, storage quota rollback, removed subscriptions');
delete state.subscriptionCache;
state.cachedSubscriptionRules = 'legacy.example.test';
assert.equal((await refresh()).ok, false);
assert.equal(state.cachedSubscriptionRules, 'legacy.example.test');
state.blockAds = false;
state.stripTracking = true;
await evaluate('updateFilter()');
assert.deepEqual(installedRules.map(x => x.id), [3]);
assert.equal(registered.size,0);
state.skipSponsors = true;
const videoId = 'Fixture0001';
const digest = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(videoId));
const prefix = Buffer.from(digest).subarray(0, 2).toString('hex');
const sponsorUrl = 'https://sponsor.ajay.app/api/skipSegments/' + prefix +
    '?category=sponsor&actionType=skip';
replies.set(sponsorUrl, [{videoID: videoId, segments: [
  {category: 'sponsor', actionType: 'skip', segment: [1, 2], videoDuration: 100},
]}]);
const segments = () => evaluate("lookupSponsorSegments('Fixture0001', 'https://www.youtube.com/watch')");
assert.deepEqual(structuredClone(await segments()), [{range: [1, 2], duration: 100}]);
state.adExceptSites = ['youtube.com'];
assert.equal((await segments()).length, 0);
console.log('PASS subscription concurrency, offline caches, exceptions, rule scope, independent tracking and SponsorBlock');

const sender = {tab: {id: 14}, documentId: 'player'};
const playlists = ['https://video.test/a.m3u8', 'https://video.test/b.mpd'];
function findPlaylist(documentId, resources) {
  let answer;
  for (const listener of messages) {
    listener({type: 'personalFindManifest', resources}, {...sender, documentId},
             result => { answer = result.url; });
  }
  return answer;
}
for (const url of playlists) {
  observeResponse({tabId: sender.tab.id, documentId: sender.documentId, statusCode: 200, url});
}
assert.equal(findPlaylist('player', playlists), '');
assert.equal(findPlaylist('player', [playlists[0]]), playlists[0]);
assert.equal(findPlaylist('other', [playlists[0]]), '');
console.log('PASS media playlist ambiguity and document isolation');
