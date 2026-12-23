import puppeteer from 'puppeteer';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {Readable} from 'node:stream';
import fs from 'node:fs/promises';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const py=process.env.PYTHON || 'python';
// The broker and CLI live in this repository's agent package.
const agentSrc=path.join(repo,'agent','src');
const temp=await fs.mkdtemp(path.join(os.tmpdir(),'zotero-bridge-test-'));
const tokenFile=path.join(temp,'bridge.token');
const token='integration-only-token-not-a-real-credential-123456';
await fs.writeFile(tokenFile, token, {mode:0o600});
let port=0;
const fileDir=path.join(temp,'files');
const broker=spawn(py,['-m','zotero_browser','serve','--port',String(port),'--token-file',tokenFile,'--file-dir',fileDir],{cwd:repo,env:{...process.env,PYTHONPATH:agentSrc},stdio:['ignore','ignore','pipe']});
await new Promise((resolve,reject)=>{
 broker.stderr.on('data',d=>{const match=/listening on 127\.0\.0\.1:(\d+)/.exec(String(d));if(match){port=Number(match[1]);resolve();}});
 broker.on('exit',code=>reject(new Error(`Broker exited before startup: ${code}`)));
});
function makePDF() {
 const content='BT /F1 12 Tf 40 750 Td (Librarian browser bridge validation 2026-10-12) Tj 0 -24 Td (Downloaded with browser cookie and saved through Zotero Connector.) Tj ET';
 const objects=['<</Type/Catalog/Pages 2 0 R>>','<</Type/Pages/Kids[3 0 R]/Count 1>>',
 '<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>',
 '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',`<</Length ${Buffer.byteLength(content)}>>\nstream\n${content}\nendstream`];
 let data='%PDF-1.4\n', offsets=[0];
 objects.forEach((object,i)=>{offsets.push(Buffer.byteLength(data));data+=`${i+1} 0 obj\n${object}\nendobj\n`;});
 const xref=Buffer.byteLength(data);data+=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
 data+=offsets.slice(1).map(o=>String(o).padStart(10,'0')+' 00000 n \n').join('');
 return Buffer.from(data+`trailer<</Size ${objects.length+1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`);
}
const pdf=makePDF();
const block=Buffer.alloc(1024*1024, 42);
function* movie() {
 yield Buffer.from('fixture video');
 for(let i=0;i<51;i++) yield block;
}
let base, uploads=[], saves=[], snapshots=[], citationStatus=429, cookieFetches=0, denyPDF=false, selectedLibrary=4, moves=[], failSelected=false, resolverTitle=null, resolved=0;
let sawPartial=false;
const fake=http.createServer(async(req,res)=>{
 const buffers=[];for await(const b of req)buffers.push(b); const bytes=Buffer.concat(buffers);
 res.setHeader('X-Zotero-Version','10.0.0');res.setHeader('Content-Type','application/json');
 const route=new URL(req.url,base||'http://127.0.0.1');
 const send=(x,status=200)=>{res.statusCode=status;res.end(JSON.stringify(x));};
 if(route.pathname==='/paper'){
  // Loading this page makes Zotero's next target lookup fail once, after the save opened its tab.
  if(route.searchParams.has('unknown'))failSelected=true;
  res.setHeader('Content-Type','text/html');res.setHeader('Set-Cookie','access=granted; Path=/; SameSite=Lax');
  res.end(`<html><head><title>Browser bridge integration paper</title><meta name="citation_title" content="Browser bridge integration paper"><meta name="citation_author" content="Fixture Author"><meta name="citation_date" content="2026"><meta name="citation_journal_title" content="Bridge Test"><meta name="citation_pdf_url" content="${base}/paper.pdf"><meta name="citation_doi" content="10.5555/bridge.1"></head><body>Browser-only PDF<a href="${base}/suppl/paper-sup-0001.pdf?token=fixture-secret">paper-sup-0001-SuppMat.pdf</a><a href="${base}/next">Next article</a><a href="${base}/suppl/landing">Supplementary information (HTML)</a><a href="${base}/suppl/download">Supplementary data (download)</a><a href="${base}/movie.mp4?sig=fixture-secret">Video clip</a><a href="${base}/broken.dat">Broken data</a><a href="#supporting-information">Supporting Information</a><div style="display:none">Hidden panel describes Movie S1.</div><iframe src="${base}/frame"></iframe>${route.searchParams.has('late')?'<script>setTimeout(()=>{const d=document.createElement("div");d.id="late-ready";document.body.append(d);},1500)</script>':''}</body></html>`);return;
 }
 // A Cloudflare-style interstitial whose title and metadata look like the paper.
 if(route.pathname==='/challenge'){
  res.setHeader('Content-Type','text/html');
  res.end('<html><head><title>Browser bridge integration paper</title><meta name="citation_title" content="Browser bridge integration paper"></head><body><div id="challenge-running">Checking your browser</div></body></html>');return;
 }
 // A citation export answers RIS, or an HTML error page when the publisher refuses it.
 if(route.pathname==='/citation'){
  res.statusCode=citationStatus;
  if(citationStatus===200){res.setHeader('Content-Type','application/x-research-info-systems');res.end('TY  - JOUR\nER  - \n');return;}
  if(citationStatus===429)res.setHeader('Retry-After','3600');
  res.setHeader('Content-Type','text/html');res.end('<html><body>Request refused</body></html>');return;
 }
 // A supplementary file behind the same cookie as the PDF, and a landing page in place of a file.
 if(route.pathname==='/suppl/paper-sup-0001.pdf'){
  if(!req.headers.cookie?.includes('access=granted'))return send({error:'browser cookie required'},403);
  res.setHeader('Content-Type','application/pdf');res.end(pdf);return;
 }
 // A PDF sent as a nameless download from a URL without an extension.
 if(route.pathname==='/suppl/download'){res.setHeader('Content-Type','application/octet-stream');res.end(pdf);return;}
 if(route.pathname==='/suppl/landing'){res.setHeader('Content-Type','text/html');res.end('<html><body>Supplementary landing</body></html>');return;}
 if(route.pathname==='/movie.mp4'){
  if(!req.headers.cookie?.includes('access=granted'))return send({error:'browser cookie required'},403);
  res.setHeader('Content-Type','video/mp4');
  Readable.from(movie()).pipe(res);return;
 }
 if(route.pathname==='/broken.dat'){
  res.setHeader('Content-Type','application/octet-stream');
  res.setHeader('Content-Length',block.length*4);
  res.setHeader('Connection','close');
  res.write(block);res.write(block);
  // End the response short only once the broker has something to discard.
  for(let n=0;n<200 && !res.destroyed;n++){
   if((await fs.readdir(fileDir)).some(name=>name.endsWith('.part'))){
    sawPartial=true;break;
   }
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  res.end();return;
 }
 if(route.pathname==='/frame'){res.setHeader('Content-Type','text/html');res.end('<html><body>Embedded frame</body></html>');return;}
 if(route.pathname==='/paper.pdf'){
  if(denyPDF || !req.headers.cookie?.includes('access=granted'))return send({error:'browser cookie required'},403);
  cookieFetches++;res.setHeader('Content-Type','application/pdf');res.end(pdf);return;
 }
 switch(route.pathname){
 case '/connector/ping':return send({prefs:{automaticSnapshots:false,downloadAssociatedFiles:true,automaticTags:true}});
 case '/connector/getSelectedCollection':if(failSelected){failSelected=false;return send({error:'fixture failure'},500);}return send({id:null,libraryID:selectedLibrary,libraryName:'Fixture Group',libraryEditable:true,filesEditable:true,editable:true,targets:[{id:'L4',name:'Fixture Group',level:0,filesEditable:true},{id:'L5',name:'Destination',level:0,filesEditable:true}]});
 case '/connector/updateSession': {const data=JSON.parse(bytes); moves.push(data);selectedLibrary=Number(data.target.slice(1));return send({});}
 case '/connector/saveItems':saves.push(JSON.parse(bytes));return send({items:JSON.parse(bytes).items},201);
 case '/connector/saveSnapshot':snapshots.push(JSON.parse(bytes));return send({},201);
 case '/connector/saveAttachment':uploads.push(bytes);return send({});
 case '/connector/hasAttachmentResolvers':return send(resolverTitle!==null);
 // Zotero answers with the title of the attachment that it stored itself.
 case '/connector/saveAttachmentFromResolver':resolved++;res.statusCode=201;res.setHeader('Content-Type','text/plain');res.end(resolverTitle);return;
 case '/connector/getTranslators':return send([]);
 default:return send({});
 }
});
await new Promise(resolve=>fake.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${fake.address().port}`;
const browser=await puppeteer.launch({headless:true,pipe:true,enableExtensions:[repo+'/build/manifestv3']});
async function cli(args){return new Promise((resolve,reject)=>{
 const p=spawn(py,['-m','zotero_browser','--json',...args,'--port',String(port),'--token-file',tokenFile],{cwd:repo,env:{...process.env,PYTHONPATH:agentSrc},stdio:['ignore','pipe','pipe']});
 let out='',err='';p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>err+=d);p.on('exit',code=>{try{resolve({code,...JSON.parse(out)});}catch{reject(Error(out+err));}});
});}
try{
 const target=await browser.waitForTarget(t=>t.type()==='service_worker',{timeout:20000}); const worker=await target.worker();
 await worker.evaluate(async()=>{await Zotero.initDeferred.promise; await Zotero.Translators.init(); for(let n=0;n<300 && Zotero.Prefs.get('lastVersion')!==Zotero.version;n++) await new Promise(r=>setTimeout(r,100));});
 const meta={translatorID:'2f22f127-101f-4f9a-b498-999999999999',label:'Bridge fixture',creator:'Test',target:'^http://127\\.0\\.0\\.1:',minVersion:'3.0',maxVersion:'',priority:1,inRepository:true,translatorType:4,browserSupport:'gcsibv',lastUpdated:'2026-10-12 00:00:00'};
 // A lower-priority translator that only accepts fallback pages, as Embedded Metadata does after a site translator fails.
 const fallbackMeta={...meta,translatorID:'2f22f127-101f-4f9a-b498-999999999998',label:'Bridge fallback fixture',priority:2};
 const fallbackCode=JSON.stringify(fallbackMeta)+'\nfunction detectWeb(doc,url){return url.includes("fallback=1")?"journalArticle":false;}\nfunction doWeb(doc,url){var item=new Zotero.Item("journalArticle");item.title="Browser bridge fallback paper";item.url=url;item.attachments=[{title:"Full Text PDF",url:url.split("/paper")[0]+"/paper.pdf",mimeType:"application/pdf"}];item.complete();}';
 const translatorCode=JSON.stringify(meta)+'\nfunction detectWeb(doc,url){if(url.includes("/frame"))return false;if(url.includes("late=1")&&!doc.querySelector("#late-ready")){Zotero.monitorDOMChanges(doc.body);return false;}return "journalArticle";}\nasync function doWeb(doc,url){if(url.includes("empty=1"))return;if(url.includes("citation=1")){var ris=await requestText(url.split("/paper")[0]+"/citation");if(!ris.startsWith("TY  -"))return;}var item=new Zotero.Item("journalArticle");item.title="Browser bridge integration paper";item.url=url;item.attachments=[{title:"Full Text PDF",url:url.replace("/paper","/paper.pdf"),mimeType:"application/pdf"}];item.complete();}';
 await worker.evaluate(async({base,meta,translatorCode,fallbackMeta,fallbackCode})=>{
  await Zotero.Prefs.set('connector.url',base+'/');await Zotero.Prefs.set('firstUse',false);
  await Zotero.Prefs.set('translatorMetadata',[meta,fallbackMeta]);
  await Zotero.Prefs.set(Zotero.Translators.PREFS_TRANSLATOR_CODE_PREFIX+meta.translatorID,translatorCode);
  await Zotero.Prefs.set(Zotero.Translators.PREFS_TRANSLATOR_CODE_PREFIX+fallbackMeta.translatorID,fallbackCode);
  Zotero.Translators._load([meta,fallbackMeta]);

 },{base,meta,translatorCode,fallbackMeta,fallbackCode});
 const settings=await browser.newPage();
 const extensionURL=target.url().replace('background-worker.js','');
 await settings.goto(extensionURL+'preferences/preferences.html#advanced');
 await settings.waitForSelector('#browser-bridge-apply');
 await settings.evaluate(()=>Zotero.initDeferred.promise);
 await settings.locator('#browser-bridge-port').fill(String(port));
 await settings.locator('#browser-bridge-token').fill(token);
 await settings.locator('#browser-bridge-enabled').click();
 await settings.locator('#browser-bridge-apply').click();
 await settings.waitForFunction(()=>document.getElementById('browser-bridge-status').textContent.startsWith('Enabled.'));
 await settings.close();
 const page=await browser.newPage();await page.goto(base+'/paper');
 assert.equal((await fetch(base+'/paper.pdf')).status,403);
 const tabID=await worker.evaluate(async base=>(await browser.tabs.query({})).find(t=>t.url===base+'/paper').id,base);
 await worker.evaluate(async id=>{
  for(let n=0;n<100;n++){
   const info=Zotero.Connector_Browser.getTabInfo(id);
   if(info.translators?.length)return;
   await new Promise(r=>setTimeout(r,100));
  }
  throw Error('translator detection timed out: '+JSON.stringify(Zotero.Connector_Browser.getTabInfo(id))+' errors='+JSON.stringify(await Zotero.Errors.getErrors()));
 },tabID);
 await worker.evaluate(async id=>{
  const frames=await browser.webNavigation.getAllFrames({tabId:id});
  for(const frame of frames.filter(f=>f.frameId!==0)) {
   await browser.scripting.executeScript({target:{tabId:id,frameIds:[frame.frameId]},func:()=>{
    // Unrelated extension listeners can acknowledge a broadcast before the
    // selected translator frame finishes its asynchronous save.
    chrome.runtime.onMessage.addListener((message,_sender,respond)=>{
     if(message[0]==='translate'){respond(null);return false;}
    });
   }});
  }
 },tabID);
 for(let n=0;n<20;n++){const s=await cli(['status']);if(s.data?.connected)break;await new Promise(r=>setTimeout(r,200));}
 const result=await cli(['save','--tab-id',String(tabID),'--target','L4','--timeout','30']);
 console.log(JSON.stringify(result));
 assert.equal(result.ok,true);assert.equal(result.code,0);assert.equal(saves.length,1);
 assert.equal(result.data.result.translator,'Bridge fixture');assert.equal(result.data.result.translatorFallback,false);assert.equal(uploads.length,1);assert.deepEqual(uploads[0],pdf);assert.ok(cookieFetches>0);
 const repeated=await cli(['save','--tab-id',String(tabID),'--target','L4','--timeout','30']);
 assert.equal(repeated.ok,true);assert.equal(saves.length,1);
 denyPDF=true;
 await page.reload();
 await worker.evaluate(async id=>{for(let n=0;n<100;n++){if(Zotero.Connector_Browser.getTabInfo(id).translators?.length)return;await new Promise(r=>setTimeout(r,100));}throw Error('redetection timeout');},tabID);
 const failed=await cli(['save','--tab-id',String(tabID),'--target','L4','--timeout','30']);
 assert.equal(failed.code,1);assert.equal(failed.ok,false);assert.equal(failed.data.result.ok,false);
 assert.equal(uploads.length,1);assert.equal(saves.length,2);
 // A normal toolbar click still returns its original translator items and saves once.
 denyPDF=false;
 await page.reload();
 await worker.evaluate(async id=>{for(let n=0;n<100;n++){if(Zotero.Connector_Browser.getTabInfo(id).translators?.length)return;await new Promise(r=>setTimeout(r,100));}throw Error('redetection timeout');},tabID);
 // The click only starts the save, as upstream's does, so the context menu's save of
 // several tabs starts each tab without waiting for the one before.
 const started=await worker.evaluate(async id=>(await Zotero.Connector_Browser.onZoteroButtonElementClick(await browser.tabs.get(id)))===undefined,tabID);
 assert.equal(started,true);
 for(let n=0;n<100 && (uploads.length<2 || saves.length<3);n++) await new Promise(r=>setTimeout(r,100));
 assert.equal(uploads.length,2);assert.equal(saves.length,3);
 const opened=await cli(['open',base+'/paper?open=1']);
 assert.equal(opened.ok,true);assert.equal(opened.data.result.tab.state,'ready');
 const inspected=await cli(['inspect','--tab-id',String(opened.data.result.tab.id)]);
 assert.equal(inspected.ok,true);assert.equal(inspected.data.result.tab.state,'ready');
 // Freeze a background tab without changing the active tab or the user's focus.
 const backgroundPage=(await browser.pages()).find(p=>p.url()===base+'/paper?open=1');
 const session=await backgroundPage.createCDPSession();
 const tabState=()=>worker.evaluate(async id=>{
  const tab=await browser.tabs.get(id);
  return {active:tab.active,frozen:tab.frozen};
 },opened.data.result.tab.id);
 try{
  await session.send('Page.setWebLifecycleState',{state:'frozen'});
  const frozen=await tabState();
  assert.equal(frozen.active,false);
  if(frozen.frozen!==undefined)assert.equal(frozen.frozen,true);
  const held=await cli(['read','--tab-id',String(opened.data.result.tab.id),'--timeout','12']);
  assert.equal(held.data?.state,'done',JSON.stringify(held.error));
  assert.equal(held.ok,false);
  assert.equal(held.data.result.waitingFor,'tab');
  assert.equal(held.data.result.tab.id,opened.data.result.tab.id);
  assert.equal((await cli(['tabs','--timeout','5'])).ok,true);
  assert.deepEqual(await tabState(),frozen);
 }
 finally{
  await session.send('Page.setWebLifecycleState',{state:'active'});
  await session.detach();
 }
 console.log('PASS: a frozen tab leaves the bridge available for the next command');
 // Reading returns fixed bibliographic fields from the real DOM, without query strings.
 const read=await cli(['read','--tab-id',String(opened.data.result.tab.id)]);
 assert.equal(read.ok,true,JSON.stringify(read));const pageInfo=read.data.result.page;
 assert.equal(pageInfo.doi,'10.5555/bridge.1');assert.deepEqual(pageInfo.pdf,{url:base+'/paper.pdf',hasQuery:false});
 assert.deepEqual(pageInfo.citation.citation_title,['Browser bridge integration paper']);
 assert.deepEqual(pageInfo.supplementary,[{text:'paper-sup-0001-SuppMat.pdf',url:base+'/suppl/paper-sup-0001.pdf',hasQuery:true},
  {text:'Supplementary information (HTML)',url:base+'/suppl/landing',hasQuery:false},
  {text:'Supplementary data (download)',url:base+'/suppl/download',hasQuery:false}]);
 assert.deepEqual(pageInfo.challengeMarkers,[]);assert.ok(!JSON.stringify(read).includes('fixture-secret'));
 console.log('PASS: read returns citation meta, DOI, PDF and supplementary candidates without query strings');
 const found=await cli(['find','--tab-id',String(opened.data.result.tab.id),'movie s1']);
 assert.equal(found.ok,true,JSON.stringify(found));assert.equal(found.data.result.count,1);
 assert.equal(found.data.result.excerpts.length,1);assert.match(found.data.result.excerpts[0],/^….*Supporting Information Hidden panel describes Movie S1\.$/);
 console.log('PASS: find counts a phrase in hidden page text and returns its excerpt');
 assert.equal((await fetch(base+'/suppl/paper-sup-0001.pdf')).status,403);
 const fetchedFile=await cli(['fetch','--tab-id',String(opened.data.result.tab.id),'--candidate','0']);
 assert.equal(fetchedFile.ok,true,JSON.stringify(fetchedFile));const file=fetchedFile.data.result.file;
 assert.equal(path.dirname(file.path),fileDir);assert.ok(file.path.endsWith('paper-sup-0001-SuppMat.pdf'));
 assert.deepEqual(await fs.readFile(file.path),pdf);assert.equal(file.size,pdf.length);assert.equal(file.contentType,'application/pdf');
 assert.equal((await fs.stat(file.path)).mode&0o777,0o600);assert.ok(!JSON.stringify(fetchedFile).includes('fixture-secret'));
 const outDir=path.join(temp,'out');await fs.mkdir(outDir);
 const fetchedPDF=await cli(['fetch','--tab-id',String(opened.data.result.tab.id),'--pdf','--out',outDir]);
 assert.equal(fetchedPDF.ok,true,JSON.stringify(fetchedPDF));assert.equal(path.dirname(fetchedPDF.data.result.file.path),outDir);
 assert.deepEqual(await fs.readFile(fetchedPDF.data.result.file.path),pdf);
 const findFetch=['fetch','--tab-id',String(opened.data.result.tab.id),'--candidate','0','--find'];
 const video=await cli([...findFetch,'Video clip']);
 assert.equal(video.ok,true,JSON.stringify(video));
 const downloaded=video.data.result.file;
 const expected=createHash('sha256'),actual=createHash('sha256');
 for(const chunk of movie())expected.update(chunk);
 for await(const chunk of createReadStream(downloaded.path))actual.update(chunk);
 assert.equal(downloaded.sha256,expected.digest('hex'));
 assert.equal(downloaded.sha256,actual.digest('hex'));
 assert.equal(downloaded.size,51*block.length+13);
 assert.equal(downloaded.name,'movie.mp4');
 assert.ok(!JSON.stringify(video).includes('fixture-secret'));
 console.log('PASS: streamed a cookie-bound video over 50 MiB and verified SHA-256');
 const before=(await fs.readdir(fileDir)).sort();
 assert.ok(!before.some(name=>name.endsWith('.part')));
 // Allow the Connector's 120 s idle timer and the next poll to report failure.
 // A CLI timeout also returns ok=false, but leaves the download running.
 const broken=await cli([...findFetch,'Broken data','--timeout','150']);
 assert.equal(broken.ok,false);
 assert.equal(broken.data?.state,'done',JSON.stringify(broken.error));
 assert.equal(broken.data.result.ok,false);
 assert.ok(sawPartial,'The broker never created a partial download');
 assert.deepEqual((await fs.readdir(fileDir)).sort(),before);
 console.log('PASS: discarded a partial download after the broker confirmed failure');
 const landing=await cli(['fetch','--tab-id',String(opened.data.result.tab.id),'--candidate','1']);
 assert.equal(landing.ok,false);assert.match(landing.data.result.error,/page/);
 const nameless=await cli(['fetch','--tab-id',String(opened.data.result.tab.id),'--candidate','2']);
 assert.equal(nameless.ok,true,JSON.stringify(nameless));assert.equal(nameless.data.result.file.contentType,'application/pdf');
 assert.deepEqual(await fs.readFile(nameless.data.result.file.path),pdf);
 console.log('PASS: fetch downloads a cookie-bound supplementary file and the citation PDF through the browser, takes a nameless download for a PDF by its first bytes, and refuses a page');
 // An interstitial holds the save by its DOM even though its title looks like the paper.
 const savesBefore=saves.length;
 const challengePage=await browser.newPage();await challengePage.goto(base+'/challenge');
 const challengeID=await worker.evaluate(async base=>(await browser.tabs.query({})).find(t=>t.url===base+'/challenge').id,base);
 const challenged=await cli(['inspect','--tab-id',String(challengeID)]);
 assert.equal(challenged.data.result.tab.state,'needs_user_action',JSON.stringify(challenged));
 assert.deepEqual(challenged.data.result.tab.challengeMarkers,['cloudflare']);
 const held=await cli(['save','--tab-id',String(challengeID),'--target','L4','--ready-timeout','1','--timeout','30']);
 assert.equal(held.ok,false);assert.equal(held.data.result.state,'needs_user_action');assert.equal(saves.length,savesBefore);
 const closedTab=await cli(['close','--tab-id',String(challengeID)]);
 assert.equal(closedTab.ok,true,JSON.stringify(closedTab));assert.equal(closedTab.data.result.tab.closed,true);
 assert.equal(await worker.evaluate(async id=>(await browser.tabs.query({})).some(t=>t.id===id),challengeID),false);
 console.log('PASS: a challenge page found in the DOM holds the save, and close removes its tab');
 const windowTab=await worker.evaluate(async url=>{const w=await browser.windows.create({url});
  for(let n=0;n<100;n++){const t=await browser.tabs.get(w.tabs[0].id);if(t.url===url)return t.id;await new Promise(r=>setTimeout(r,100));}
  throw Error('window did not load');},base+'/paper?window=1');
 const windowsBefore=await worker.evaluate(async()=>(await browser.windows.getAll()).length);
 const closedWindow=await cli(['close','--tab-id',String(windowTab),'--window']);
 assert.equal(closedWindow.ok,true,JSON.stringify(closedWindow));assert.deepEqual(closedWindow.data.result.window,{closed:true,tabCount:1});
 assert.equal(await worker.evaluate(async()=>(await browser.windows.getAll()).length),windowsBefore-1);
 console.log('PASS: close --window removes the window holding a tab');
 const fromURL=await cli(['save','--url',base+'/paper?save=1','--target','L4','--timeout','30']);
 assert.equal(fromURL.ok,true);assert.equal(saves.length,4);assert.equal(uploads.length,3);
 // New background tabs must not replace the active tab, and close only on success.
 const activeBefore=await worker.evaluate(async()=> (await browser.tabs.query({active:true,currentWindow:true}))[0].id);
 const background=await cli(['save','--url',base+'/paper?background=1','--target','L4','--background','--close-on-success','--timeout','30']);
 assert.equal(background.ok,true);assert.equal(background.data.result.tab.closed,true);
 assert.equal(await worker.evaluate(async()=> (await browser.tabs.query({active:true,currentWindow:true}))[0].id),activeBefore);
 assert.equal(await worker.evaluate(async id=> (await browser.tabs.query({})).some(t=>t.id===id),background.data.result.tab.id),false);
 denyPDF=true;
 const retained=await cli(['save','--url',base+'/paper?background=failed','--target','L4','--background','--close-on-success','--timeout','30']);
 assert.equal(retained.ok,false);assert.equal(retained.data.result.tab.closed,false);
 const retainedID=retained.data.result.tab.id;
 assert.equal(await worker.evaluate(async id=> (await browser.tabs.get(id)).active,retainedID),false);
 const focused=await cli(['focus','--tab-id',String(retainedID)]);
 assert.equal(focused.ok,true);
 assert.equal(await worker.evaluate(async id=> (await browser.tabs.get(id)).active,retainedID),true);
 denyPDF=false;
 const batch=await cli(['batch',base+'/paper?batch=1',base+'/paper?batch=2','--target','L4','--interval','0.5','--timeout','30']);
 assert.equal(batch.ok,true);assert.equal(batch.data.completed.length,2);
 assert.ok(batch.data.completed.every(e=>e.result.tab.closed && e.result.items[0].attachments[0].fromResolver===false));
 assert.equal(batch.data.deferred.length,0);
 // When the publisher refuses the PDF, Zotero can store one from its resolvers instead.
 assert.equal(resolved,0);denyPDF=true;resolverTitle='Accepted Version';const uploadsBeforeResolver=uploads.length;
 const viaResolver=await cli(['save','--url',base+'/paper?resolver=1','--target','L4','--background','--close-on-success','--timeout','30']);
 assert.equal(viaResolver.ok,true,JSON.stringify(viaResolver));assert.equal(resolved,1);assert.equal(uploads.length,uploadsBeforeResolver);
 const [resolverPDF]=viaResolver.data.result.items[0].attachments;
 assert.equal(resolverPDF.fromResolver,true);assert.equal(resolverPDF.stored,true);assert.equal(resolverPDF.title,'Accepted Version');
 assert.equal(viaResolver.data.result.tab.closed,false);assert.equal(viaResolver.data.result.tab.closeReason,'pdf_from_resolver');
 const resolverBatch=await cli(['batch',base+'/paper?resolver=2','--target','L4','--timeout','30']);
 assert.equal(resolverBatch.ok,true,JSON.stringify(resolverBatch));assert.equal(resolverBatch.code,0);
 assert.equal(resolverBatch.data.completed.length,0);assert.equal(resolverBatch.data.from_resolver.length,1);
 assert.equal(resolverBatch.data.from_resolver[0].result.tab.closed,false);
 denyPDF=false;resolverTitle=null;
 // The kept tab can still give the publisher's PDF once access is back.
 const recovered=await cli(['fetch','--tab-id',String(viaResolver.data.result.tab.id),'--pdf']);
 assert.equal(recovered.ok,true,JSON.stringify(recovered));assert.deepEqual(await fs.readFile(recovered.data.result.file.path),pdf);
 console.log('PASS: a PDF from Zotero\'s resolvers is marked, keeps its tab and is listed apart in a batch');
 const lateStarted=Date.now();
 const late=await cli(['save','--url',base+'/paper?late=1','--destination','L4','--background','--close-on-success','--ready-timeout','10','--timeout','30']);
 assert.equal(late.ok,true,JSON.stringify(late));assert.equal(late.data.result.tab.closed,true);
 assert.equal(late.data.result.items[0].attachments[0].stored,true);
 assert.ok(Date.now()-lateStarted>=1500);
 console.log('PASS: translator detected after a DOM change saves PDF without a second request');
 const moved=await cli(['save','--url',base+'/paper?destination=1','--target','L4','--destination','L5','--background','--close-on-success','--timeout','30']);
 assert.equal(moved.ok,true);assert.equal(moved.data.result.destinationApplied,true);
 assert.equal(moved.data.result.target,'L5');assert.equal(moved.data.result.libraryID,5);
 assert.equal(moved.data.result.tab.closed,true);assert.equal(moves.length,1);
 assert.equal(moves[0].sessionID,moved.data.result.sessionID);
 console.log('PASS: destination invokes native session update and confirms final target');
 // A translation with no items saves nothing, keeps the tab and can be retried on it.
 selectedLibrary=4;const savesBeforeEmpty=saves.length;
 const empty=await cli(['save','--url',base+'/paper?empty=1','--target','L4','--background','--close-on-success','--timeout','30']);
 assert.equal(empty.ok,false,JSON.stringify(empty));assert.equal(empty.data.result.state,'no_items',JSON.stringify(empty));
 assert.equal(empty.data.result.tab.closed,false);assert.equal(saves.length,savesBeforeEmpty);
 const emptyID=empty.data.result.tab.id;
 const emptyAgain=await cli(['save','--tab-id',String(emptyID),'--target','L4','--timeout','30']);
 assert.equal(emptyAgain.data.result.state,'no_items',JSON.stringify(emptyAgain));assert.equal(saves.length,savesBeforeEmpty);
 // An empty toolbar session is translated again instead of being reported as the CLI result.
 await worker.evaluate(async id=>Zotero.Connector_Browser.onZoteroButtonElementClick(await browser.tabs.get(id)),emptyID);
 for(let n=0;n<100 && saves.length===savesBeforeEmpty;n++) await new Promise(r=>setTimeout(r,100));
 assert.equal(saves.length,savesBeforeEmpty+1);assert.equal(saves.at(-1).items.length,0);
 const afterToolbar=await cli(['save','--tab-id',String(emptyID),'--target','L4','--timeout','30']);
 assert.equal(afterToolbar.data.result.state,'no_items',JSON.stringify(afterToolbar));assert.equal(saves.length,savesBeforeEmpty+1);
 console.log('PASS: empty translation saves nothing, keeps its tab and retries without a reload, also after an empty toolbar save');
 // A refused translator request saves nothing in place of a PDF and keeps the tab for a retry.
 const waitDetected=async id=>worker.evaluate(async id=>{for(let n=0;n<100;n++){if(Zotero.Connector_Browser.getTabInfo(id).translators?.length)return;await new Promise(r=>setTimeout(r,100));}throw Error('detection timeout');},id);
 selectedLibrary=4;
 for(const status of [403,429]){
  citationStatus=status;const s0=saves.length,n0=snapshots.length;
  const refused=await cli(['save','--url',base+'/paper?citation=1&status='+status,'--target','L4','--background','--close-on-success','--timeout','30']);
  assert.equal(refused.ok,false,JSON.stringify(refused));assert.equal(refused.data.result.state,'translator_failed',JSON.stringify(refused));
  assert.equal(refused.data.result.httpStatus,status,JSON.stringify(refused));assert.equal(refused.data.result.desktopSaved,false);
  assert.equal(refused.data.result.tab.closed,false);assert.equal(saves.length,s0);assert.equal(snapshots.length,n0);
  if(status===403){
   citationStatus=200;
   const retried=await cli(['save','--tab-id',String(refused.data.result.tab.id),'--target','L4','--timeout','30']);
   assert.equal(retried.ok,true,JSON.stringify(retried));assert.equal(retried.data.result.sessionReused,false);assert.equal(saves.length,s0+1);
  }
 }
 console.log('PASS: refused translator request (403, and 429 beyond the backoff limit) saves nothing, reports its status and retries on the same tab');
 // The toolbar keeps upstream's fallback to a webpage save.
 citationStatus=403;
 const toolbarPage=await browser.newPage();await toolbarPage.goto(base+'/paper?citation=1&toolbar=1');
 const toolbarID=await worker.evaluate(async u=>(await browser.tabs.query({})).find(t=>t.url===u).id,base+'/paper?citation=1&toolbar=1');
 await waitDetected(toolbarID);
 const snapshotsBeforeToolbar=snapshots.length,savesBeforeToolbar=saves.length;
 await worker.evaluate(async id=>Zotero.Connector_Browser.onZoteroButtonElementClick(await browser.tabs.get(id)),toolbarID);
 for(let n=0;n<100 && snapshots.length===snapshotsBeforeToolbar;n++) await new Promise(r=>setTimeout(r,100));
 assert.equal(snapshots.length,snapshotsBeforeToolbar+1);assert.equal(saves.length,savesBeforeToolbar);
 // A failed site translator followed by a successful one is named in the receipt.
 const fallback=await cli(['save','--url',base+'/paper?citation=1&fallback=1','--target','L4','--background','--close-on-success','--timeout','30']);
 assert.equal(fallback.ok,true,JSON.stringify(fallback));
 assert.equal(fallback.data.result.translator,'Bridge fallback fixture');assert.equal(fallback.data.result.translatorFallback,true);
 console.log('PASS: toolbar keeps the webpage fallback, and a translator fallback is named in the CLI receipt');
 // An exception after a save opened its tab is an unknown outcome: the tab stays, and the result names the cause.
 const savesBeforeUnknown=saves.length;
 const unknown=await cli(['save','--url',base+'/paper?unknown=1','--target','L4','--background','--close-on-success','--timeout','30']);
 assert.equal(unknown.ok,false,JSON.stringify(unknown));assert.equal(unknown.data.result.state,'outcome_unknown',JSON.stringify(unknown));
 assert.equal(unknown.data.result.cause,'Connector Communication Error: Method getSelectedCollection failed',JSON.stringify(unknown));
 assert.equal(unknown.data.result.tab.closed,false);assert.equal(saves.length,savesBeforeUnknown);
 const afterUnknown=await cli(['save','--tab-id',String(unknown.data.result.tab.id),'--target','L4','--timeout','30']);
 assert.equal(afterUnknown.ok,true,JSON.stringify(afterUnknown));assert.equal(saves.length,savesBeforeUnknown+1);
 console.log('PASS: an exception after the tab was opened is reported as an unknown outcome with its cause, and the tab saves on retry');
 // hide minimizes the tab's window in place. Headless Chromium does not restore a
 // minimized window on focus, so restoring is left to checks in a real browser.
 const hidden=await cli(['hide','--tab-id',String(toolbarID)]);
 assert.equal(hidden.ok,true,JSON.stringify(hidden));assert.equal(hidden.data.result.windowState,'minimized');
 assert.equal(await worker.evaluate(async id=>(await browser.windows.get((await browser.tabs.get(id)).windowId)).state,toolbarID),'minimized');
 console.log('PASS: hide minimizes the window holding a tab');
 console.log('PASS: CLI batch saves both PDFs and closes only generated tabs');
 console.log('PASS: background PDF save and cleanup, focus preservation, failed tab retention and explicit focus');
 console.log('PASS: actual translator, cookie-bound PDF, binary upload, repeat safety, failed-PDF receipt, ordinary toolbar save and URL-driven opening/saving');
}catch(e){console.error(e);process.exitCode=1;}
finally{await browser.close();fake.close();broker.kill();await fs.rm(temp,{recursive:true,force:true});}
