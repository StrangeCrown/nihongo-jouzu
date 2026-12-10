
const fs=require('fs'),path=require('path'),vm=require('vm');
let listener=null;
const cfg=require('./config');
const settings={endpoint:cfg.endpoint,apiKey:'',model:cfg.model,mode:'replace',target:'English',enabled:true,disabledSites:[],maxChars:1600,maxSegments:32,temperature:0.2,timeoutSec:120,disableThinking:true,extraBody:'',schemaVersion:'1.3.2'};
globalThis.chrome={storage:{local:{_d:{settings,cache:{}},async get(k){return k?{[k]:this._d[k]}:{...this._d};},async set(o){Object.assign(this._d,o);}},onChanged:{addListener(){}}},runtime:{onMessage:{addListener:f=>listener=f},onInstalled:{addListener(){}},lastError:null},tabs:{onRemoved:{addListener(){}},query:async()=>[]},action:{setBadgeText(){},setBadgeBackgroundColor(){}},commands:{onCommand:{addListener(){}}}};
vm.runInThisContext(fs.readFileSync(path.join(__dirname,'..','src','background.js'),'utf8'),{filename:'background.js'});
const send=m=>new Promise(r=>listener(m,{tab:{id:1}},r));
(async()=>{
  for (const t of ['JP-日本語','JP-日本語 チャンネル','# JP-日本語','日本語','保存']) {
    const r=await send({type:'translate',texts:[t]});
    console.log(JSON.stringify(t),'→',JSON.stringify((r.translations||[])[0]),'| err:',JSON.stringify(String(r.error||'').slice(0,80)));
  }
  process.exit(0);
})();
