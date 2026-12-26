// Synthetic accounts from the previous release, encrypted in a temporary database.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,mkdirSync,writeFileSync,cpSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const core=resolve(process.env.SWITCHBOARD_CORE);
const load=name=>import(pathToFileURL(join(core,name+'.ts')).href);
const root=mkdtempSync(join(tmpdir(),'plugin-upgrade-'));
process.env.SWITCHBOARD_DATA_DIR=root;
const db=await load('server/db');
const {run,one,initDb}=db;
const {initKey,encrypt,decrypt}=await load('server/crypto');
const {connectionStamp,protectSettings}=await load('server/plugins/upgrade-settings');
const {approve,saveDecision,isolatedPackage}=await load('server/plugins/sandbox/approval');
const {isolatedInstance}=await load('server/plugins/sandbox/instance');
const {inspectHost}=await load('server/plugins/migrate-host');
const {hostFields}=await load('server/plugins/sandbox/host-api');
const {profileServices}=await load('server/plugins/sandbox/host-profile');
const {connectionBindings}=await load('server/plugins/sandbox/local');
const {config}=await load('server/config');
const helpers={'oauth2':await load('plugins/oauth2/index'),'api-key':await load('plugins/api-key/index')};

const repo='tader/switchboard-plugin-home-assistant',ids=['home-assistant'];
const from='7bee93545660cb604ee30fee15a481bbcaa93d79',previousFiles=['plugin.json','index.ts','websocket.ts','openapi.json'];
const settings={},servers=[],features=['local'];
const mode=()=> 'local';
function fixture(service,method) {
  return {url:'http://127.0.0.1:8123',...(method==='token'?{token:'synthetic-access'}:{})};
}
function respond(url,method,body,headers) {
  assert.equal(url.origin,'http://127.0.0.1:8123');
  if(method==='POST') {
    assert.equal(url.pathname,'/auth/token');
    const form=new URLSearchParams(body);
    assert.equal(form.get('client_id'),config.publicUrl+'/');
    return Response.json({access_token:'synthetic-access',refresh_token:form.has('refresh_token')?'rotated':'synthetic-refresh',expires_in:3600});
  }
  assert.equal(url.pathname,'/api/config');
  assert.equal(new Headers(headers).get('authorization'),'Bearer synthetic-access');
  return Response.json({location_name:'Test'});
}
async function checkReference(service,conn){
  const doc=await service.openapi(conn);
  assert.equal(Object.keys(doc.paths).length,19);
}

const login=async (auth,values)=>{
  const args={config:values,state:'test-flow',callbackUrl:'https://example.test/return'};
  const result=await auth.connect(args);
  if(!result.redirect) return result;
  assert.equal(new URL(result.redirect).searchParams.get('client_id'),settings.clientId??config.publicUrl+'/');
  return auth.callback({...args,pending:result.pending,params:{state:args.state,code:'synthetic-code'}});
};
try {
  initKey();initDb();
  run("INSERT INTO users(id,username,created_at) VALUES('u','sample',1)");
  const get=cid=>one('SELECT * FROM connections WHERE id=?',cid);
  for(const id of ids){
    const path='plugins/'+id,to='b'.repeat(40);
    const old=join(root,'previous',id);
    mkdirSync(old,{recursive:true});
    for(const file of previousFiles) writeFileSync(join(old,file),execFileSync('git',['show',from+':'+path+'/'+file]));
    const legacy=(await import(pathToFileURL(join(old,'index.ts')).href)).default({settings,publicUrl:config.publicUrl,require:key=>helpers[key]}).services;
    const before=JSON.parse(readFileSync(join(old,'plugin.json')));
    const dir=join(root,'plugins',id);
    cpSync(path,dir,{recursive:true});
    const manifest=JSON.parse(readFileSync(join(path,'plugin.json')));
    const source={type:'github',repo,path,commit:to};
    const pkg=isolatedPackage(dir,manifest,source);
    saveDecision(id,approve(pkg,'admin',features,servers));
    const rows=[];
    for(const service of legacy) for(const auth of service.authMethods) {
      const key=service.id+'-'+auth.id;
      const values=fixture(service.id,auth.id);
      globalThis.fetch=async (url,options)=>respond(new URL(url),options.method??'GET',options.body,options.headers);
      const result=await login(auth,values);
      const previous=result.config??values;
      const target=service.baseUrl({methodId:auth.id,config:previous});
      run(`INSERT INTO connections(id,user_id,service_id,method_id,name,account_id,account_label,config_enc,credentials_enc,created_at,updated_at)
        VALUES(?,'u',?,?,?,?,?,?,?,1,1)`,key,service.id,auth.id,key,result.account.id??null,result.account.label,encrypt(previous),encrypt(result.credentials));
      rows.push({row:get(key),values,target});
    }
    globalThis.fetch=()=>{throw new Error('Unexpected transport')};
    const retired=protectSettings({manifest:before,source:{...source,commit:from}},{manifest,source},
      encrypt(settings),rows.map(({row})=>connectionStamp(row)));
    run('INSERT INTO plugins(id,source,settings_enc) VALUES(?,?,?)',id,JSON.stringify(source),retired);
    for(const {row,target} of rows) {
      const method=row.method_id;
      const profile={digest:pkg.digest,method,service:row.service_id,target,mode:mode(method)};
      const pin={id,repo,path,from,to,permissions:manifest.permissions,profile};
      for(const change of [{target:'https://example.invalid'},{digest:'0'.repeat(64)},{service:'another'}])
        await assert.rejects(inspectHost({...pin,profile:{...profile,...change}},row.id));
      const review=await inspectHost(pin,row.id);
      assert.doesNotMatch(JSON.stringify(review),/synthetic-secret|synthetic-refresh|synthetic-password/);
      db.db.exec('BEGIN IMMEDIATE');
      try {
        await inspectHost(pin,row.id,review.review);
        db.db.exec('COMMIT');
      } catch(error) {db.db.exec('ROLLBACK');throw error;}
      await assert.rejects(inspectHost(pin,row.id));
    }
    const saved=decrypt(one('SELECT settings_enc FROM plugins WHERE id=?',id).settings_enc);
    for(const [i,field] of hostFields({id,source,manifest}).entries())
      assert.equal(saved[field.key],settings[['clientId','clientSecret'][i]]);
    const instance=await isolatedInstance({id,manifest,source,dir,enabled:true,origin:'installed',services:[],logs:[],status:'active'},
      undefined,undefined,settings.clientSecret,settings.clientId);
    try {
      const entries=await profileServices(isolatedPackage(dir,manifest,source),new AbortController().signal,
        settings.clientId,settings.clientSecret,
        async (_grants,url,_signal,verb,body,_cookies,_values,_stream,_upload,_check,headers)=>
          respond(new URL(url),verb,body,headers));
      for(const {row,values,target} of rows) {
        const current=get(row.id);
        const live=instance.services.find(s=>s.id===row.service_id);
        for(const field of ['id','account_id','credentials_enc','binding_revision','user_id']) assert.equal(current[field],row[field]);
        const conn={id:row.id,serviceId:row.service_id,methodId:current.method_id,account:{id:current.account_id},credentials:decrypt(current.credentials_enc),config:decrypt(current.config_enc)};
        assert.ok(connectionBindings.get(live)(conn));
        assert.equal(live.baseUrl(conn),target);
        assert.equal(connectionBindings.get(live)({...conn,config:{...conn.config,profileTarget:'https://another.invalid'}}),false);
        const {service}=entries.find(e=>e.service.id===row.service_id);
        const auth=service.authMethods.find(m=>m.id===current.method_id);
        const fresh=await login(auth,values);
        assert.equal(fresh.account.id??null,row.account_id);
        assert.equal(fresh.config.profileTarget,target);
        const request={url:new URL(target+'/test'),method:'GET',headers:new Headers()};
        const refreshed=await auth.authorize(request,conn,{force:true});
        assert.ok(request.headers.get('authorization'));
        if(row.method_id==='oauth') assert.equal(refreshed.credentials.refreshToken,'rotated');
        assert.throws(()=>live.baseUrl({...conn,config:{...conn.config,profileTarget:'https://another.invalid'}}));
        await assert.rejects(async()=>auth.authorize({...request,url:new URL('https://another.invalid/')},conn,{}));
        await checkReference(service,conn,row.method_id);
      }
    } finally {await instance.dispose?.();}
    console.log('Verified '+rows.length+' '+id+' upgrade scenarios, fresh sign-ins and target binding');
  }
} finally {db.db?.close();rmSync(root,{recursive:true,force:true,maxRetries:5});}
