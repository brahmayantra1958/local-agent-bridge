#!/usr/bin/env node
import { createBridge } from '../src/index.mjs';
import { verifyCommunication } from '../src/verification.mjs';
import { loadRoutingProfile } from '../src/routing.mjs';
import { delegate } from '../src/delegation.mjs';
import { dispatchImageTask } from '../src/images.mjs';
import { createCoordinator } from '../src/coordination.mjs';
import { createRecoveryDispatcher } from '../src/recovery-dispatch.mjs';
import { joinChat, selfTest } from '../src/join.mjs';
import { registerExternal, unregisterExternal, listExternals } from '../src/external-senders.mjs';
import { createChatDirectory } from '../src/chats.mjs';
import { parseChatAddress, idSession } from '../src/session-routing.mjs';
import { DEFAULT_CODE_ROOT, recordIncident, readIncident, listIncidents, repairBridge, isIgnorableCliError } from '../src/incident-repair.mjs';
import { configureReporting, submitErrorReport, listIncomingReports, intakeErrorReport } from '../src/error-report.mjs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const args=process.argv.slice(2),command=args.shift();const options={};
try{
  for(let i=0;i<args.length;i+=2){if(!args[i].startsWith('--')||args[i+1]===undefined)throw new Error('Expected --option value');if(options[args[i].slice(2)]!==undefined)throw new Error('Duplicate option');options[args[i].slice(2)]=args[i+1];}
  // Distinctive values of this command line: they identify the running chat in its app's
  // own history only when the app's environment does not name the chat.
  const markers=['id','body-file','task-file','request-file','report-file','error-file','to','body'].map(name=>options[name])
    .filter(value=>typeof value==='string'&&value.length>=8).map(value=>value.slice(0,200));
  const bridge=createBridge({root:options.root??DEFAULT_CODE_ROOT,chatDirectory:createChatDirectory({markers})});
  const bool=(name,fallback=false)=>{if(options[name]===undefined)return fallback;if(!['true','false'].includes(options[name]))throw new Error('--'+name+' must be true or false');return options[name]==='true';};
  const sessionFile=async name=>options[name]?JSON.parse(await readFile(options[name],'utf8')):undefined;
  // --chat <app>:<id or title> names the chat running the command (claim, reply, inbox).
  const chat=async()=>{if(options.chat===undefined)return undefined;const address=parseChatAddress(options.chat);
    if(!address?.selector)throw new Error('--chat must be <app>:<chat id or title>');
    // <app>:self is the chat running this command (a chat the bridge just created names itself so).
    if(address.selector==='self'){const found=await bridge.identify(address.app);if(!found?.detected||found.app!==address.app)throw new Error('This command is not running inside a '+address.app+' chat');return found.session;}
    return idSession(address.app,address.selector)??(await bridge.resolveChat(options.chat)).session;};
  const execution={deferErrors:true,autoWake:bool('auto-wake',true),versionCheck:bool('version-check',true),scopeGuard:bool('scope-guard',true),holdGuard:bool('hold-guard',true),...(options['response-timeout-ms']?{responseTimeoutMs:Number(options['response-timeout-ms'])}:{})};
  const routes={senderSession:await sessionFile('sender-session-file'),recipientSession:await sessionFile('recipient-session-file')};
  // An external sender (ext:<name>) proves itself with the UTF-8 token in this file; the library checks it.
  const tokenFile=async name=>options[name]===undefined?undefined:await readFile(options[name],'utf8');
  const sender=async()=>{const senderToken=await tokenFile('sender-token-file');return senderToken===undefined?{}:{senderToken};};
  // Commands that need only the sending app: --from, else the app of the running chat.
  const fromApp=async()=>{if(options.from!==undefined)return parseChatAddress(options.from)?.app??options.from;
    const found=await bridge.identify();if(!found?.detected)throw new Error('Could not tell which chat runs this command. '+(found?.nextAction??'Pass --from <app>.'));return found.app;};
  let result;const body=options['body-file']?await readFile(options['body-file'],'utf8'):options.body;
  switch(command){
    case 'send':result=await bridge.send({from:options.from,to:options.to,body,kind:options.kind,id:options.id,replyTo:options['reply-to'],correlationId:options.correlation,...routes},{...execution,...await sender(),
      newChat:{title:options.title,model:options.model,effort:options.effort,folder:options.folder,project:options.project,via:options.via}});break;
    case 'new':result=await bridge.newChat({app:options.app,title:options.title,model:options.model,effort:options.effort,folder:options.folder,project:options.project,via:options.via,from:options.from,kind:options.kind,body,id:options.id});break;
    case 'reply':{const replyChat=await chat();const to=options.to===undefined?undefined:parseChatAddress(options.to);
      result=await bridge.reply(options.agent,options.id,{body,kind:options.kind,
        senderSession:routes.senderSession??replyChat,
        recipientSession:routes.recipientSession??(to?.selector?idSession(to.app,to.selector)??(await bridge.resolveChat(options.to)).session:undefined),...execution,
        // The result file is the bridge's own input, not a delegated write.
        ...(options['body-file']?{scopeExclude:resolve(options['body-file'])}:{})});break;}
    case 'receive':result=await bridge.receive(options.agent,options.id,{...await sender(),session:await chat()});break;
    case 'claim':result=await bridge.claim(options.agent,options.id,{session:await sessionFile('session-file')??await chat(),consumerId:options['consumer-id'],resume:bool('resume')});break;
    case 'supersede':result=await bridge.supersede(options.id,options.by);break;
    case 'flush':result=await bridge.flush({to:options.to,...(options.limit===undefined?{}:{limit:Number(options.limit)}),...execution});break;
    case 'inbox':result=await bridge.inbox(options.agent,{pending:bool('pending',true),session:await sessionFile('session-file')??await chat(),includeBodies:bool('include-bodies',true),...await sender()});break;
    case 'read':result=await bridge.read(options.agent);break;
    case 'status':result=await bridge.status({includeBodies:bool('include-bodies'),id:options.id});break;
    case 'check':result=await bridge.check(options.id);break;
    case 'resume':result=await bridge.resume(options.id,{...execution,adoptClaim:bool('adopt-claim')});break;
    case 'delegate':result=await delegate(bridge,{from:options.from,profile:await loadRoutingProfile(options.profile,{root:bridge.root}),taskType:options['task-type'],task:JSON.parse(await readFile(options['task-file'],'utf8')),runner:options.runner,sessionId:options['session-id'],evidence:options['evidence-file']?JSON.parse(await readFile(options['evidence-file'],'utf8')):undefined,
      sendOptions:{scopeGuard:execution.scopeGuard,holdGuard:execution.holdGuard,versionCheck:execution.versionCheck}});break;
    case 'image':result=await dispatchImageTask(bridge,{from:await fromApp(),request:JSON.parse(await readFile(options['request-file'],'utf8')),webSkillPath:options['skill-path']});break;
    case 'bind':result=await createCoordinator({bridge}).register({requestId:options.id,runId:options['run-id'],source:options.source??'external',eventAvailable:options['event-available']!=='false'});break;
    case 'finish':result=await createCoordinator({bridge,deliveryOptions:execution}).finish(JSON.parse(await readFile(options['report-file'],'utf8')));break;
    case 'recover':result=await createCoordinator({bridge,recoveryDelegate:createRecoveryDispatcher({bridge,from:await fromApp(),to:options.to??'codex'})}).recover(JSON.parse(await readFile(options['error-file'],'utf8')),JSON.parse(await readFile(options['task-file'],'utf8')));break;
    case 'verify':{const record=bool('record-versions');result=verifyCommunication(await bridge.status(),{agents:await bridge.registeredAgents()});if(!result.passed)process.exitCode=1;
      // Opt-in: evidence restricted to the currently installed app versions; record stores verified apps.
      if(record||bool('versions')){result.currentVersions=await bridge.verifyAppVersions({record});if(record&&!result.currentVersions.allVerified)process.exitCode=1;}break;}
    case 'versions':result=await bridge.appVersions();break;
    case 'join':result=await joinChat(bridge,{agent:options.agent,code:options.code,replace:bool('replace')});break;
    // External senders: user actions run by the program at its user's request, never by a peer chat.
    case 'register-external':result=await registerExternal(bridge,{name:options.name,label:options.label,mode:options.mode,token:await tokenFile('token-file'),replace:bool('replace')});break;
    case 'unregister-external':result=await unregisterExternal(bridge,{name:options.name,token:await tokenFile('token-file')});break;
    case 'externals':result=await listExternals(bridge);break;
    case 'selftest':result=await selfTest(bridge);break;
    case 'reservations':result=await bridge.reservations();break;
    case 'release':result=await bridge.releaseScope(options.id);break;
    case 'scope-check':result=await bridge.scopeCheck(options.id);break;
    case 'discover':result=await bridge.discover({app:options.app,models:bool('models',true)});break;
    case 'whoami':result=await bridge.identify(options.app);break;
    case 'diagnose':{const target=parseChatAddress(options.agent);
      result=await bridge.diagnose(target?.app??options.agent,{session:await sessionFile('session-file')??(target?.selector?(await bridge.resolveChat(options.agent)).session:undefined)});break;}
    case 'incidents':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot inspect local incidents');
      result=await listIncidents(bridge.root,{status:options.status??'all'});break;
    case 'incident':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot manage incidents');
      result=bool('record')
        ?await recordIncident({stateRoot:bridge.root,codeRoot:options['code-root']??DEFAULT_CODE_ROOT,surface:'manual',
          command:options['failed-command']??'manual',optionNames:Object.keys(options),
          error:Object.assign(new Error(body??options.summary??'Manual incident report'),options.code?{code:options.code}:{}),
          transportFailure:options.phase?{code:options.code??'MANUAL_ERROR',phase:options.phase}:undefined,
          createStateIfMissing:true,forceNew:bool('force-new')})
        :await readIncident(bridge.root,options.id??options.incident);break;
    case 'repair':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot run repair');
      result=await repairBridge(bridge,{codeRoot:options['code-root']??DEFAULT_CODE_ROOT,incidentId:options.incident??options.id,
        dryRun:bool('dry-run',false),fixSkills:bool('fix-skills',true),flush:bool('flush',true),
        restoreBaseline:bool('restore-baseline',false),
        restorePaths:options['restore-files']?options['restore-files'].split(',').map(s=>s.trim()).filter(Boolean):undefined,
        markFixed:options['mark-fixed'],verifiedByTest:options['verified-by-test']===undefined?undefined:bool('verified-by-test')});break;
    case 'doctor':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot run doctor');
      result=await repairBridge(bridge,{codeRoot:options['code-root']??DEFAULT_CODE_ROOT,incidentId:options.incident??options.id,
        dryRun:!bool('fix',false),fixSkills:bool('fix-skills',true),flush:bool('fix',false)&&bool('flush',true)});break;
    case 'report-config':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot change reporting settings');
      result=await configureReporting(bridge,{repository:options.repo,remote:options.remote,mode:options.mode,
        autoSubmit:options['auto-submit']===undefined?undefined:bool('auto-submit')});break;
    case 'report':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot submit git reports');
      result=await submitErrorReport(bridge,{codeRoot:options['code-root']??DEFAULT_CODE_ROOT,incidentId:options.incident??options.id,
        summary:body??options.summary,repo:options.repo,remote:options.remote,mode:options.mode,branch:options.branch,
        pr:bool('pr',false),fork:bool('fork',false),includeFix:bool('include-fix',true),dryRun:bool('dry-run',false)});break;
    case 'reports':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot list git reports');
      result=await listIncomingReports(bridge,{codeRoot:options['code-root']??DEFAULT_CODE_ROOT,repo:options.repo,remote:options.remote});break;
    case 'intake':if(options['sender-token-file']!==undefined)throw new Error('External senders cannot intake git reports');
      result=await intakeErrorReport(bridge,{codeRoot:options['code-root']??DEFAULT_CODE_ROOT,repo:options.repo,remote:options.remote,
        branch:options.branch,issue:options.issue,bundlePath:options.bundle,apply:bool('apply',false),
        checkout:options.checkout==='true'?true:options.checkout==='false'?false:options.checkout,force:bool('force',false)});break;
    default:throw new Error('Usage: agent-bridge send|reply|claim|receive|inbox|flush|supersede|read|status|check|resume|delegate|image|bind|finish|recover|new|discover|whoami|diagnose|verify|versions|join|selftest|reservations|release|scope-check|register-external|unregister-external|externals|incidents|incident|repair|doctor|report-config|report|reports|intake [--root PATH] [--id UUID] [--from APP[:CHAT]] [--to APP[:TITLE|ID]] [--chat APP:CHAT] [--body TEXT|--body-file FILE] [--sender-token-file FILE]');
  }
  if(result?.status?.requiresAttention===true&&result?.status?.transportFailure){
    try{const rec=await recordIncident({stateRoot:bridge.root,codeRoot:DEFAULT_CODE_ROOT,surface:'cli',command,
      optionNames:Object.keys(options),transportFailure:result.status.transportFailure});if(rec)result.incidentId=rec.incidentId;}catch{}
  }
  if(result?.requiresAttention===true||result?.status?.requiresAttention===true)process.exitCode=2;
  process.stdout.write(JSON.stringify(result,null,2)+'\n');
}catch(e){
  let incidentMeta={};
  try{if(!isIgnorableCliError(e,command)){const rec=await recordIncident({stateRoot:options.root??DEFAULT_CODE_ROOT,
    codeRoot:DEFAULT_CODE_ROOT,surface:'cli',command,optionNames:Object.keys(options),error:e});
    if(rec)incidentMeta={incidentId:rec.incidentId,repairHint:'Run agent-bridge repair, or fix and report with agent-bridge report --incident '+rec.incidentId};}}catch{}
  process.stderr.write(JSON.stringify({error:e.message,...incidentMeta})+'\n');process.exitCode=1;
}
