import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createBridge } from '../src/index.mjs';
import { wakeAntigravity } from '../src/antigravity-wake.mjs';
import { sendAntigravity, inspectAntigravity } from '../src/adapters/antigravity.mjs';

test('Gemini cold recovery preserves the original envelope and a late uncertain native receipt prevents replay',async t=>{
  const root=await mkdtemp(join(tmpdir(),'bridge-gemini-wake-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,'.bridge'));
  const target={conversationId:randomUUID(),projectId:randomUUID()};
  const config={home:root,agents:{codex:{threadId:randomUUID(),hostId:'local'},gemini:target}};
  const configBytes=JSON.stringify(config);
  await writeFile(join(root,'.bridge/config.json'),configBytes);
  const outage=()=>Object.assign(new Error('PRIVATE native path'),{code:'ANTIGRAVITY_ENDPOINT_UNAVAILABLE',
    delivery:{submitted:false,phase:'preflight',retryable:false}});
  let awake=false,launches=0,wakes=0,clock=0,nativeSends=0,latePrompt;
  const transportCalls=[],nativeInputs=[];
  const history=()=>({status:'CASCADE_RUN_STATUS_IDLE',numTotalSteps:1+nativeInputs.length,trajectory:{
    cascadeId:target.conversationId,metadata:{projectId:target.projectId},steps:[
      {type:'CORTEX_STEP_TYPE_USER_INPUT',userInput:{userResponse:'prior work',
        userConfig:{plannerConfig:{planModel:'MODEL_PLACEHOLDER_M417'}}}},
      ...nativeInputs.map(content=>({type:'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',systemMessage:{agentMessage:{content}}}))
    ]}});
  const sidecar=async(operation,payload)=>{
    if(!awake)throw outage();
    if(operation==='ping')return {};
    assert.equal(payload.conversationId,target.conversationId);
    if(operation==='metadata')return {...target,status:'CASCADE_RUN_STATUS_IDLE'};
    assert.equal(operation,'send');
    assert.equal(payload.projectId,target.projectId);
    nativeSends++;
    if(nativeSends===2){latePrompt=payload.prompt;throw Object.assign(new Error('SECRET PRIVATE argv'),{killed:true});}
    nativeInputs.push(payload.prompt);return {conversationId:target.conversationId,status:'accepted'};
  };
  const readTranscript=async()=>history();
  const adapter=async(route,prompt,settings,message,options)=>{
    transportCalls.push({route:{...route},prompt,id:message.id});
    if(!awake)throw outage();
    return sendAntigravity(route,prompt,settings,message,{...options,sidecar,readTranscript});
  };
  const bridge=createBridge({root,adapters:{gemini:adapter},inspectors:{gemini:(route,settings,message)=>
    inspectAntigravity(route,settings,message,{sidecar,readTranscript})},wakers:{gemini:(route,settings,options)=>{
      wakes++;
      return wakeAntigravity(route,settings,{...options,now:()=>clock,wait:async ms=>{clock+=ms;},
        sidecar,sidecarEnabled:async()=>true,applicationRunning:async()=>false,isFile:async()=>true,
        launchApplication:async()=>{launches++;awake=true;}});
    }}});
  const originalId=randomUUID();
  const delivered=await bridge.send({id:originalId,from:'codex',to:'gemini',body:'original task'},{maxAttempts:1});
  assert.equal(delivered.status.receiptState,'recipient-observed');
  assert.equal(delivered.status.wake.method,'managed-sidecar');
  assert.equal(launches,1);assert.equal(wakes,1);assert.equal(nativeSends,1);
  assert.deepEqual(transportCalls[0],transportCalls[1]);
  const originalFile=join(root,'.bridge/messages',originalId+'.json'),originalBytes=await readFile(originalFile);
  assert.equal(JSON.parse(originalBytes).recipientSession.conversationId,target.conversationId);
  assert.equal(JSON.parse(originalBytes).id,originalId);

  // The native CLI times out after invocation. Its input appears later; this
  // is evidence to observe, never authorization to make a second native send.
  const uncertain=await bridge.send({from:'codex',to:'gemini',body:'late native receipt'},{maxAttempts:1});
  assert.equal(uncertain.status.transportState,'uncertain');
  assert.equal(uncertain.status.receiptState,'unconfirmed');
  assert.equal(nativeSends,2);
  nativeInputs.push(latePrompt);
  const late=await bridge.resume(uncertain.message.id,{maxAttempts:1});
  assert.equal(late.resumed,false);assert.equal(late.reason,'delivery-already-submitted');
  assert.equal(late.status.receiptState,'recipient-observed');
  assert.equal(nativeSends,2);assert.equal(launches,1);assert.equal(wakes,1);
  assert.equal((await readFile(originalFile)).equals(originalBytes),true);
  assert.equal(await readFile(join(root,'.bridge/config.json'),'utf8'),configBytes);
  assert.doesNotMatch(JSON.stringify(await bridge.receipts()),/SECRET|PRIVATE/);
});
