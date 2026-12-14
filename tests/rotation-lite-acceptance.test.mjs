// 会话自动轮换（rotationLite）验收补充测试：只用合成数据和临时目录，不联网、不调用付费模型、不碰真实微信。
// 运行：node --test tests/rotation-lite-acceptance.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRotationLite,liteRates} from '../src/rotation-lite.mjs';
import {createRotationLibrary} from '../src/rotation-library.mjs';
import {atomicWrite} from '../src/state.mjs';

const read=p=>JSON.parse(fs.readFileSync(new URL(p,import.meta.url),'utf8'));
const CARD=read('../vendor/xiaoqian_schedule/price-card.json');
const CALENDAR=read('../vendor/calendar-2026.json');
const SUMMARY='主人的偏好和事实\n喜欢简洁。\n未完成事项\n无。\n最近话题\n轮换。\n关系和语气\n自然。';

// ---------- 1. 价卡与日历 ----------
test('2026 工作日高峰可以定价（基线）',()=>{
 const r=liteRates(CARD,'deepseek-flash',Date.parse('2026-12-14T02:00:00Z'),CALENDAR); // 周一 10:00 北京时间
 assert.equal(r.band,'peak');
});
test('风险：2027 年工作日高峰时段因节假日日历只覆盖 2026 而无法定价',()=>{
 assert.throws(()=>liteRates(CARD,'deepseek-flash',Date.parse('2027-01-04T02:00:00Z'),CALENDAR),/PRICE_CALENDAR_UNKNOWN/);
 // 低谷时段不查日历，所以 2027 年只在低谷能定价：观测与自动轮换会在高峰反复失败并进入 6 小时冷却。
 assert.equal(liteRates(CARD,'deepseek-flash',Date.parse('2027-01-04T12:00:00Z'),CALENDAR).band,'offpeak');
});
test('风险：配置示例里的模型名 deepseek-chat 不在价卡里，自动轮换无法计价',()=>{
 const example=read('../docs/config.example.json');
 assert.ok(!CARD.models[example.model.model],'示例模型名已在价卡中，此风险不存在');
 assert.throws(()=>liteRates(CARD,example.model.model,Date.parse('2026-12-14T02:00:00Z'),CALENDAR),/PRICE_MODEL_MISSING/);
});

// ---------- 2. 真实图书馆适配层 + 检索索引延迟 ----------
function fixture(t,{lagMs}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'xq-accept-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const audit=[],calls=[];
 const chat={id:'owner',title:'SYNTHETIC',owner:true,mode:'private'};
 const state={sessionId:'old-session',binding:'b'.repeat(64),created:true,bootstrapped:true,messages:{},deliveries:{}};
 const store={file:path.join(root,'bridge.json'),data:{chats:{owner:state},paused:false},save(){atomicWrite(this.file,this.data);},audit(code,id,extra){audit.push({code,id,...extra});}};
 store.save();
 const events=[{seq:0,type:'assistant/message',data:{usage:{inputTokens:100,cacheReadTokens:0,outputTokens:1}}}];
 const messages=[{role:'user',content:[{type:'text',text:'SYNTHETIC 你好'}]},{role:'assistant',content:[{type:'text',text:'SYNTHETIC 收到'}]}];
 const makeHandle=(id,handoff)=>{
  const own=id==='old-session'?events:[];
  const session={id,get seq(){return own.length;},eventAt:i=>own[i],deriveMessages:()=>id==='old-session'?messages:[]};
  const assembly=()=>({tools:[{name:'safe_tool'}],sections:[{name:'xiaoqian-persona',text:'SYNTHETIC PERSONA'},...(handoff?[{name:'xiaoqian-rotation-handoff',text:handoff}]:[])]});
  return {agent:{id,session,status:'idle',inbox:{nextTurn:[],nextStep:[]},ctx:{systemPrompt:{assemble:async()=>assembly()}}},disposed:false,async dispose(){this.disposed=true;}};
 };
 const old=makeHandle('old-session');let chain=Promise.resolve();
 const core={store,closed:false,model:{provider:'synthetic',model:'synthetic'},capabilities:{ownerNativeTools:['safe_tool']},features:{persona:()=>'SYNTHETIC PERSONA'},
  handles:new Map([['owner',old]]),state:()=>store.data.chats.owner,
  serial(fn){const job=chain.then(fn);chain=job.catch(()=>{});return job;},
  async openHandle(_id,{sessionId,handoff}){return makeHandle(sessionId,handoff);}};
 // 模拟主图书馆：写入立即可读，但全文检索要 lagMs 之后才能搜到（模拟索引同步延迟）。
 const notes=new Map(),written=[];
 const adapter={async call(_chat,method,args){
  if(method==='write'){const id='notes/n'+notes.size;notes.set(id,args.content);written.push({at:Date.now(),content:args.content});return {data:{permalink:id}};}
  if(method==='read')return {data:{content:notes.get(args.identifier)}};
  if(method==='search')return {data:{results:written.filter(w=>w.content.includes(args.query)&&Date.now()-w.at>=lagMs)}};
  throw Error('UNEXPECTED_METHOD');
 }};
 const library=createRotationLibrary({adapter,chatId:'owner',root:path.join(root,'library'),namespace:'synthetic'});
 const config={stateDir:root,chats:[chat],model:core.model,rotationLite:{enabled:true,baseline:100,prices:{peak:{hit:0.1,miss:1,output:0},offpeak:{hit:0.05,miss:0.5,output:0}}}};
 const service=createRotationLite({getCore:()=>core,hostCtx:{sessions:{flush:async()=>true}},config,library,
  model:async()=>{calls.push(1);return SUMMARY;}});
 t.after(()=>service.close());
 return {root,audit,calls,core,old,
  async manualTick(){fs.writeFileSync(path.join(root,'rotation-request.json'),'{}');await service.tick();}};
}

test('检索索引延迟很短（≈0.1 秒）时，手动轮换完成且只调用一次摘要',async t=>{
 const f=fixture(t,{lagMs:100});await f.manualTick();
 assert.notEqual(f.core.state().sessionId,'old-session');
 assert.equal(f.calls.length,1);
 assert.equal(f.audit.at(-1).code,'ROTATION_LITE_COMMITTED');
});

test('风险：检索索引延迟约 0.5 秒时，已付费摘要之后才因回读重试额度用完而失败',async t=>{
 const f=fixture(t,{lagMs:500});await f.manualTick();
 const last=f.audit.at(-1);
 assert.equal(last.code,'ROTATION_LITE_FAILED');
 assert.equal(last.reason,'ARCHIVE_RETRIEVAL_NOT_CONFIRMED');
 assert.equal(last.stage,'summary');       // 失败发生在摘要阶段之后的存档回读
 assert.equal(f.calls.length,1);            // 摘要已经调用（真实环境里就是一笔已付费请求）
 assert.equal(f.core.state().sessionId,'old-session');
 assert.equal(f.old.disposed,false);
});

test('检索索引延迟超过约 1 秒时，在摘要之前失败，不花钱、不切换',async t=>{
 const f=fixture(t,{lagMs:1500});await f.manualTick();
 const last=f.audit.at(-1);
 assert.equal(last.code,'ROTATION_LITE_FAILED');
 assert.equal(last.reason,'ARCHIVE_RETRIEVAL_NOT_CONFIRMED');
 assert.equal(last.stage,'archive');
 assert.equal(f.calls.length,0);
 assert.equal(f.core.state().sessionId,'old-session');
});
