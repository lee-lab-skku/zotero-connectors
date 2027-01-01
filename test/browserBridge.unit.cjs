// Node contract tests: node --test test/browserBridge.unit.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const nodeCrypto = require('node:crypto');
const sha256 = data => nodeCrypto.createHash('sha256').update(data).digest('hex');
const hmac = (token, text) => nodeCrypto.createHmac('sha256', token).update(text).digest('hex');
// A broker reply with the proof that only a holder of the token can compute.
function brokerReply(token, headers, status, body, options = {}) {
    const value = 'proof' in options ? options.proof : hmac(token, ['zotero-browser-response', headers['X-Bridge-Nonce'], status, sha256(body)].join('\n'));
    return {ok: status < 300, status, headers: {get: name => name === 'X-Bridge-Proof' ? value : null}, text: async () => body};
}
function context() {
    // Short waits run at once. Page and job deadlines are kept in
    // c.timers for a test to fire.
    const c = { URL, console, AbortSignal, AbortController, TextDecoder, timers: [], crypto: globalThis.crypto, TextEncoder, calls: [], selected: {
        id: null, libraryID: 4, libraryName: 'Group', libraryEditable: true, filesEditable: true,
        targets: [{id: 'L4', name: 'Group'}]
    }};
    c.Zotero = {
        initDeferred: { promise: { then() {} } },
        Prefs: { get: () => false },
        logError: error => c.logged.push(error),
        Connector: { checkIsOnline: async () => true, callMethod: async () => c.selected },
        Connector_Browser: { getTabInfo: () => ({translators: [{label:'Fixture'}], detectionDone: true}),
            onZoteroButtonElementClick: async (...args) => { c.calls.push(args); return c.receipt; } }
    };
    c.browser = { tabs: { get: async id => ({id, url: 'https://journal.example/article', status: 'complete'}),
        query: async () => [{id: 1, url: 'https://journal.example/article?token=secret', title: 'Paper'}] } };
    c.setTimeout = (callback, ms) => ms >= 5000 ? c.timers.push(callback) : callback();
    c.clearTimeout = id => { if (id) c.timers[id - 1] = null; };
    // Repeating timers never fire by themselves; a test calls the one it checks.
    c.intervals = [];
    c.setInterval = (callback, ms) => c.intervals.push({callback, ms});
    c.clearInterval = id => { if (id) c.intervals[id - 1] = null; };
    c.activated = new Set(); c.logged = [];
    c.browser.tabs.onActivated = {addListener: f => c.activated.add(f), removeListener: f => c.activated.delete(f)};
    c.receipt = {sessionID: 'session', desktopSaved: true, target: 'L4', items: [{attachments: [{mimeType: 'application/pdf', stored: true}]}]};
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(path.join(root, 'src/browserExt/browserBridge.js'), 'utf8'), c);
    return c;
}
test('uses the toolbar entry point and keeps a group target', async () => {
    const c = context();
    const result = await c.Zotero.BrowserBridge.execute({action: 'save', tab_id: 1, target: 'L4'});
    assert.equal(result.ok, true);
    assert.equal(result.libraryID, 4);
    assert.equal(c.calls.length, 1);
    assert.equal(c.calls[0][1].cliSave, true);
});
test('mismatched target prevents a write', async () => {
    const c = context();
    await assert.rejects(c.Zotero.BrowserBridge.execute({action: 'save', tab_id: 1, target: 'L1'}), /Select L1/);
    assert.equal(c.calls.length, 0);
});
test('metadata alone or linked PDF is not acquisition success', async () => {
    for (const attachments of [[], [{mimeType: 'application/pdf', stored: false}]]) {
        const c = context(); c.receipt.items[0].attachments = attachments;
        const result = await c.Zotero.BrowserBridge.execute({action: 'save', tab_id: 1});
        assert.equal(result.ok, false);
        assert.equal(result.sessionID, 'session');
    }
});
test('tabs do not disclose signed query strings', async () => {
    const result = await context().Zotero.BrowserBridge.execute({action: 'tabs'});
    assert.equal(result.tabs[0].url, 'https://journal.example/article');
});
test('page receipts track failed, stored and linked attachments separately', () => {
    const c = context();
    Object.assign(c.Zotero, {Messaging: {sendMessage() {}}, ItemTypes: {getImageSrc() {}}, getString: s => s});
    vm.runInContext(fs.readFileSync(path.join(root, 'src/common/inject/pageSaving.js'), 'utf8'), c);
    const page = c.Zotero.PageSaving;
    page.sessionDetails = {id: 's', items: [{id: 'p', title: 'Paper'}]};
    for (const [id, progress, snapshot] of [['failed', false, true], ['stored', 100, true], ['linked', 100, false]]) {
        page._onAttachmentProgress({id, parentItem: 'p', mimeType: 'application/pdf', snapshot}, progress, progress===false ? 'download failed' : undefined);
    }
    const attachments = page._cliReceipt().items[0].attachments;
    assert.equal(attachments.find(a => a.connectorAttachmentID === 'stored').stored, true);
    assert.equal(attachments.find(a => a.connectorAttachmentID === 'failed').stored, false);
    assert.equal(attachments.find(a => a.connectorAttachmentID === 'linked').stored, false);
});
test('page receipts mark a PDF that Zotero fetched through its resolvers', () => {
    const c = context();
    Object.assign(c.Zotero, {Messaging: {sendMessage() {}}, ItemTypes: {getImageSrc() {}}, getString: s => s});
    vm.runInContext(fs.readFileSync(path.join(root, 'src/common/inject/pageSaving.js'), 'utf8'), c);
    const page = c.Zotero.PageSaving;
    page.sessionDetails = {id: 's', items: [{id: 'p', title: 'Paper'}]};
    const attachment = {id: 'main', parentItem: 'p', title: 'Full Text PDF', mimeType: 'application/pdf'};
    page._onAttachmentProgress(attachment, 100);
    assert.equal(page._cliReceipt().items[0].attachments[0].fromResolver, false);
    // The item saver renames and flags the attachment whose download failed.
    page._onAttachmentProgress(Object.assign(attachment, {title: 'Accepted Version', isOpenAccess: true}), 100);
    const [stored] = page._cliReceipt().items[0].attachments;
    assert.equal(stored.fromResolver, true);
    assert.equal(stored.stored, true);
    assert.equal(stored.title, 'Accepted Version');
});

test('previous receipt from another target cannot be reported as a new group save', async () => {
    const c = context(); c.receipt.target = 'L1';
    const result = await c.Zotero.BrowserBridge.execute({action: 'save', tab_id: 1, target: 'L4'});
    assert.equal(result.ok, false);
});
test('detection must complete before invoking the toolbar action', async () => {
    const c = context(); c.Zotero.Connector_Browser.getTabInfo = () => ({translators: []});
    const result = await c.Zotero.BrowserBridge.execute({action: 'save', tab_id: 1});
    assert.equal(result.ok, false);assert.equal(result.state, 'loading');
    assert.equal(c.calls.length, 0);
});

test('URL saving opens the tab itself and waits before the same toolbar call', async () => {
    const c = context(); let opened;
    c.browser.tabs.create = async options => {opened=options;return {id: 9};};
    const result = await c.Zotero.BrowserBridge.execute({action: 'save', url:'https://journal.example/article'});
    assert.equal(result.ok,true);assert.equal(opened.url,'https://journal.example/article');
    assert.equal(c.calls[0][0].id,9);
});
test('CAPTCHA title is returned before creating any library item', async () => {
    const c = context();
    c.browser.tabs.get = async id => ({id,url:'https://journal.example/article',title:'Just a moment...',status:'complete'});
    const result = await c.Zotero.BrowserBridge.execute({action:'save',tab_id:1});
    assert.equal(result.ok,false);assert.equal(result.state,'needs_user_action');assert.equal(c.calls.length,0);
});

test('a publisher re-detection during saving does not erase the CLI receipt', async () => {
    const c = context();
    Object.assign(c.Zotero, {
        Messaging:{sendMessage:async()=>undefined},
        Inject:{checkActionToServer:async()=>true},
        Utilities:{randomString:()=> 'stable-session'},
        Promise:{delay:async()=>{}},debug(){},logError(){}
    });
    c.document={location:{href:'https://journal.example/article'}};
    vm.runInContext(fs.readFileSync(path.join(root,'src/common/inject/pageSaving.js'),'utf8'),c);
    const page=c.Zotero.PageSaving;
    page.translators=[{translatorID:'t',label:'Fixture',itemType:'journalArticle'}];
    page.translateAndSave=async function(){
        const session=this.sessionDetails;
        session.items=[{id:'parent',title:'Paper'}];
        session.desktopSaved=true;session.target='L4';
        session.attachmentProgress={pdf:{parentItem:'parent',mimeType:'application/pdf',stored:true}};
        this.sessionDetails={}; // asynchronous publisher re-detection replaced the active page state
        return session.items;
    };
    const result=await page.onTranslate('t',{cliSave:true});
    assert.equal(result.sessionID,'stable-session');
    assert.equal(result.items[0].attachments[0].stored,true);
});

test('transient challenge can clear before requesting user intervention', async () => {
    const c=context();let reads=0;
    c.browser.tabs.get=async id=>({id,url:'https://journal.example/article',status:'complete',title:++reads<3?'Just a moment...':'Paper'});
    const result=await c.Zotero.BrowserBridge.execute({action:'save',tab_id:1});
    assert.equal(result.ok,true);assert.ok(reads>=3);
});
test('destination change while opening a URL stops before writing', async () => {
    const c=context();
    c.browser.tabs.create=async()=>{c.selected={...c.selected,libraryID:1};return {id:9};};
    const result=await c.Zotero.BrowserBridge.execute({action:'save',url:'https://journal.example/article'});
    assert.equal(result.ok,false);assert.equal(c.calls.length,0);
});

function backgroundContext() {
    const c = context();
    c.tab = {id: 9, windowId: 2, url: 'https://journal.example/article', status: 'complete', active: false};
    c.browser.tabs.create = async options => {c.openOptions = options; return c.tab;};
    c.browser.tabs.get = async () => c.tab;
    c.browser.tabs.remove = async id => {c.removed = id;};
    return c;
}
const backgroundSave = {action:'save',url:'https://journal.example/article',background:true,close_on_success:true};
test('background success closes only its created inactive tab', async () => {
    const c=backgroundContext();const result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(c.openOptions.active,false);assert.equal(c.removed,9);
    assert.equal(result.ok,true);assert.equal(result.tab.closed,true);assert.equal(c.activated.size,0);
});
test('partial save keeps its background tab and receipt', async () => {
    const c=backgroundContext();c.receipt.items[0].attachments=[];
    const result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(result.ok,false);assert.equal(result.tab.closed,false);assert.equal(c.removed,undefined);
    assert.equal(result.sessionID,'session');
});
test('a PDF from Zotero\'s resolvers is a success that keeps its created tab', async () => {
    for (const [attachments, closed] of [
        [[{mimeType: 'application/pdf', stored: true, fromResolver: true}], false],
        [[{mimeType: 'application/pdf', stored: true, fromResolver: false}], true],
        // Only a stored file counts, and an older page script sends no field.
        [[{mimeType: 'application/pdf', stored: true}, {mimeType: 'application/pdf', stored: false, fromResolver: true}], true],
    ]) {
        const c = backgroundContext(); c.receipt.items[0].attachments = attachments;
        const result = await c.Zotero.BrowserBridge.execute(backgroundSave);
        assert.equal(result.ok, true);
        assert.equal(result.tab.closed, closed);
        assert.equal(result.tab.closeReason, closed ? undefined : 'pdf_from_resolver');
        assert.equal(c.removed, closed ? 9 : undefined);
    }
});
test('a tab that a person used keeps that reason when its PDF came from a resolver', async () => {
    const c = backgroundContext();
    c.receipt.items[0].attachments = [{mimeType: 'application/pdf', stored: true, fromResolver: true}];
    c.Zotero.Connector_Browser.onZoteroButtonElementClick = async () => {
        for (const f of c.activated) f({tabId: 9});
        return c.receipt;
    };
    const result = await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(result.ok, true);
    assert.equal(result.tab.closed, false);
    assert.equal(result.tab.closeReason, 'tab_changed_or_activated');
    assert.equal(c.removed, undefined);
});
test('challenge and unknown outcomes retain the created tab ID', async () => {
    const c=backgroundContext();c.tab.title='Just a moment...';
    let result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(result.state,'needs_user_action');assert.equal(result.tab.id,9);assert.equal(c.removed,undefined);
    c.tab.title='Paper';c.Zotero.Connector_Browser.onZoteroButtonElementClick=async()=>{throw Error('private URL');};
    result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(result.state,'outcome_unknown');assert.equal(result.tab.id,9);assert.equal(c.removed,undefined);
    assert.ok(!result.error.includes('private URL'));
});
test('existing tabs are never automatically closed', async () => {
    const c=backgroundContext();const result=await c.Zotero.BrowserBridge.execute({action:'save',tab_id:9,close_on_success:true});
    assert.equal(result.ok,true);assert.equal(result.tab.closeReason,'existing_tab');assert.equal(c.removed,undefined);
});
test('user activation, pinning or navigation preserves the tab', async () => {
    for(const change of ['activation','pin','url']) {
        const c=backgroundContext();
        c.Zotero.Connector_Browser.onZoteroButtonElementClick=async()=>{
            if(change==='activation') for(const f of c.activated) f({tabId:9});
            if(change==='pin') c.tab.pinned=true;
            if(change==='url') c.tab.url='https://journal.example/other';
            return c.receipt;
        };
        const result=await c.Zotero.BrowserBridge.execute(backgroundSave);
        assert.equal(result.ok,true);assert.equal(c.removed,undefined);assert.equal(result.tab.closeReason,'tab_changed_or_activated');
    }
});
test('cleanup failure preserves successful receipt', async () => {
    const c=backgroundContext();c.browser.tabs.remove=async()=>{throw Error('closed elsewhere');};
    const result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(result.ok,true);assert.equal(result.sessionID,'session');assert.equal(result.tab.closeReason,'cleanup_unavailable');
});
test('focus explicitly activates the requested tab and its window', async () => {
    const c=backgroundContext();c.browser.tabs.update=async(id,options)=>{c.focusTab={id,...options};};
    c.browser.windows={update:async(id,options)=>{c.focusWindow={id,...options};}};
    const result=await c.Zotero.BrowserBridge.execute({action:'focus',tab_id:9});
    assert.equal(result.ok,true);assert.equal(c.focusTab.id,9);assert.equal(c.focusTab.active,true);
    assert.equal(c.focusWindow.id,2);assert.equal(c.focusWindow.focused,true);assert.equal(c.calls.length,0);
});

test('hide minimizes the window holding the tab without changing tabs', async () => {
    const c=backgroundContext();let state='normal';
    c.browser.tabs.update=async()=>{throw Error('hide must not activate tabs');};
    c.browser.windows={update:async(id,options)=>{c.hideWindow={id,...options};state=options.state;},get:async id=>({id,state})};
    const result=await c.Zotero.BrowserBridge.execute({action:'hide',tab_id:9});
    assert.equal(result.ok,true);assert.equal(result.windowState,'minimized');
    assert.equal(c.hideWindow.id,2);assert.equal(c.hideWindow.state,'minimized');assert.equal(c.calls.length,0);
});

test('hide reports a window that stayed visible', async () => {
    const c=backgroundContext();
    c.browser.windows={update:async()=>{},get:async id=>({id,state:'normal'})};
    const result=await c.Zotero.BrowserBridge.execute({action:'hide',tab_id:9});
    assert.equal(result.ok,false);assert.equal(result.windowState,'normal');assert.match(result.error,/^Connector /);
});

test('minimize minimizes every window of the profile without a tab', async () => {
    const c=backgroundContext();const states={1:'normal',2:'maximized'};
    c.browser.windows={getAll:async options=>{c.windowQuery=options;return Object.keys(states).map(id=>({id:Number(id)}));},
        update:async(id,options)=>{states[id]=options.state;},get:async id=>({id,state:states[id]})};
    const result=await c.Zotero.BrowserBridge.execute({action:'minimize'});
    assert.equal(result.ok,true);assert.equal(result.windows,2);assert.equal(result.error,undefined);
    assert.equal(JSON.stringify(c.windowQuery),JSON.stringify({windowTypes:['normal']}));assert.deepEqual(states,{1:'minimized',2:'minimized'});assert.equal(c.calls.length,0);
});

test('minimize reports windows that stayed visible', async () => {
    const c=backgroundContext();
    c.browser.windows={getAll:async()=>[{id:1},{id:2}],update:async()=>{},get:async id=>({id,state:id===1?'minimized':'normal'})};
    const result=await c.Zotero.BrowserBridge.execute({action:'minimize'});
    assert.equal(result.ok,false);assert.equal(result.windows,2);assert.match(result.error,/^Connector could not minimize 1 of 2 windows/);
});

// A minimal document for the in-page functions, which normally run through scripting.executeScript.
// Widgets are {token, width, height, badge}; text nodes are {value, script}.
function fakeDocument({url='https://journal.example/doi/10.1002/adfm.202312345', meta=[], links=[], widgets=[], interstitial=false, text=[]}) {
    const element=attributes=>({getAttribute:name=>attributes[name] ?? null});
    return {URL:url, body:{}, querySelectorAll(selector) {
        if(selector.startsWith('meta'))return meta.map(([name,content])=>element({name,content}));
        if(selector==='a[href]')return links.map(([text,href])=>({...element({}),href,textContent:text}));
        return widgets.filter(w=>selector.includes(w.token)).map(w=>({style:{visibility:'visible',display:'block'},
            getBoundingClientRect:()=>({width:w.width ?? 300,height:w.height ?? 80}),
            closest:s=>w.badge && s.includes('grecaptcha-badge') ? {} : null}));
    }, querySelector:selector=>interstitial && selector.includes('#challenge-running') ? {} : null,
    createTreeWalker() {
        const nodes=text.map(t=>({nodeValue:t.value,parentElement:{closest:s=>t.script && s.includes('script') ? {} : null}}));
        let i=0;return {nextNode:()=>nodes[i++] || null};
    }};
}
function tabPageContext(page) {
    const c=backgroundContext();
    // The in-page functions were compiled in this context, so this is the document they see.
    c.document=fakeDocument(page);c.getComputedStyle=e=>e.style;c.NodeFilter={SHOW_TEXT:4};c.injected=[];
    c.browser.scripting={executeScript:async({target,func,args=[]})=>{
        c.injected.push({target,name:func.name});
        return [{result:func(...args)}];
    }};
    return c;
}

test('frozen and discarded tabs defer page work without focusing, saving or closing', async () => {
    for (const flag of ['frozen','discarded']) {
        for (const request of [{action:'read'}, {action:'find',text:'data'}, {action:'fetch',pdf:true},
                {action:'inspect'}, {action:'save'}, backgroundSave, {action:'open',url:backgroundSave.url}]) {
            const c=tabPageContext({});
            c.Zotero.Connector_Browser.setKeepServiceWorkerAlive=()=>{};
            c.tab[flag]=true;
            if (flag==='discarded') c.tab.status='unloaded';
            const job=request.url ? request : {...request,tab_id:9};
            const result=await c.Zotero.BrowserBridge.execute(job);
            assert.equal(result.ok,false);
            assert.equal(result.state,'loading');
            assert.equal(result.waitingFor,'tab');
            assert.match(result.error,new RegExp(flag));
            assert.equal(result.tab.id,9);
            assert.equal(result.tab.createdByRequest,!!request.url);
            assert.equal(result.tab.closed,false);
            assert.equal(c.tab.active,false);
            assert.equal(c.injected.length,0);
            assert.equal(c.calls.length,0);
            assert.equal(c.removed,undefined);
            assert.equal(c.timers.filter(Boolean).length,0);
        }
    }
});

test('a freeze during the final target check prevents the toolbar click even on a PDF', async () => {
    const c=tabPageContext({});
    let checks=0;
    c.Zotero.Connector_Browser.getTabInfo=()=>({isPDF:true,detectionDone:true});
    c.Zotero.Connector.callMethod=async()=>{
        if (++checks===2) c.tab.frozen=true;
        return c.selected;
    };
    const result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(checks,2);
    assert.equal(result.waitingFor,'tab');
    assert.equal(c.calls.length,0);
    assert.equal(c.removed,undefined);
});

test('a late page script cannot start a save or block subsequent jobs', async () => {
    for (const action of ['read','inspect','save']) {
        const c=tabPageContext({});
        let finish;
        c.browser.scripting.executeScript=()=>new Promise(resolve=>{finish=resolve;});
        const bridge=c.Zotero.BrowserBridge;
        const pending=bridge.execute({action,tab_id:9});
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(typeof finish,'function');
        assert.equal(c.timers.filter(Boolean).length,2);
        c.timers[1]();
        const result=await pending;
        assert.equal(result.waitingFor,'tab');
        assert.match(result.error,/did not respond/);
        assert.equal(c.timers.filter(Boolean).length,0);
        assert.equal((await bridge.execute({action:'tabs'})).ok,true);
        finish([{result:{markers:[]}}]);
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(c.calls.length,0);
    }
});

test('a tab the request opened waits out an unanswered page script within the readiness budget', async () => {
    for (const request of [backgroundSave, {action:'open',url:backgroundSave.url}]) {
        const c=tabPageContext({});
        let now=0;
        c.Date={now:()=>now};
        const answer=c.browser.scripting.executeScript;
        let finish;
        c.browser.scripting.executeScript=options=>finish ? answer(options) : new Promise(resolve=>{finish=resolve;});
        const pending=c.Zotero.BrowserBridge.execute(request);
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(typeof finish,'function');
        assert.equal(c.timers.filter(Boolean).length,2);
        now=5000;
        c.timers[1]();
        const result=await pending;
        assert.equal(result.ok,true);
        assert.equal(result.tab.id,9);
        assert.equal(result.tab.createdByRequest,true);
        assert.equal(c.timers.filter(Boolean).length,0);
        const saves=request.action==='save' ? 1 : 0;
        assert.equal(c.calls.length,saves);
        // The answer that came too late changes nothing.
        finish([{result:{markers:[],page:true}}]);
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(c.calls.length,saves);
    }
});

test('an opened tab that stays unanswered through the readiness budget is reported as unresponsive', async () => {
    const c=tabPageContext({});
    let now=0, scripts=0;
    c.Date={now:()=>now};
    c.browser.scripting.executeScript=()=>{scripts++;return new Promise(()=>{});};
    const pending=c.Zotero.BrowserBridge.execute({...backgroundSave,ready_timeout:8});
    for (const time of [5000,10000]) {
        await new Promise(resolve=>setImmediate(resolve));
        const waiting=c.timers.filter(Boolean);
        assert.equal(waiting.length,2);
        now=time;
        waiting[1]();
    }
    const result=await pending;
    assert.equal(result.ok,false);
    assert.equal(result.state,'loading');
    assert.equal(result.waitingFor,'tab');
    assert.match(result.error,/did not respond/);
    assert.equal(result.tab.id,9);
    assert.equal(result.tab.createdByRequest,true);
    assert.equal(result.tab.closed,false);
    assert.equal(scripts,2);
    assert.equal(c.calls.length,0);
    assert.equal(c.removed,undefined);
    assert.equal(c.timers.filter(Boolean).length,0);
});

test('read returns citation meta, DOI, PDF and supplementary links without query strings', async () => {
    const c=tabPageContext({
        meta:[['citation_title','Paper'],['citation_doi','10.1002/adfm.202312345'],['citation_pdf_url','https://journal.example/doi/pdf/10.1002/adfm.202312345?token=secret'],
            ['og:title','Not bibliographic'],...Array.from({length:60},(_,i)=>['citation_reference','Ref '+i])],
        links:[['adfm202312345-sup-0001-SuppMat.pdf','https://journal.example/action/downloadSupplement?doi=10.1002&file=sup-0001.pdf'],
            ['Supplementary information PDF','https://journal.example/suppdata/d0/py/d0py1.pdf'],
            ['Supporting Information','https://journal.example/doi/10.1002/adfm.202312345#support-information-section'],
            ['Inbox (3)','https://mail.example/inbox?session=secret'],['Next article','https://journal.example/doi/10.1002/next'],
            ['Supporting info again','javascript:void(0)'],
            ['Peer Review File','https://static-content.example/esm/art%3A10.1038%2Fs1/MediaObjects/41467_2023_1_MOESM2_ESM.pdf'],
            ['https://doi.org/10.1371/journal.pone.0115069.s001','https://doi.org/10.1371/journal.pone.0115069.s001'],
            ['ZIP-Document','https://journal.example/2073-4360/12/4/875/s1'],['Section 1','https://journal.example/2073-4360/12/4/875/htm'],
            ['Article','https://doi.org/10.3390%2Fs24010186'],
            ['ZIP-Document, 1.2 MB','https://journal.example/article/10.3390/polym14132708/s1'],
            ['Sensors article','https://journal.example/article/10.3390/s24010186'],
            ['Article page','https://journal.example/article/10.3390/polym14132708/htm']],
        widgets:[{token:'cf-turnstile'}]});
    // Compare plain copies, since objects made inside the vm context have its own prototypes.
    const result=JSON.parse(JSON.stringify(await c.Zotero.BrowserBridge.execute({action:'read',tab_id:9})));
    assert.equal(result.ok,true);assert.ok(c.injected.every(i=>i.target.tabId===9));
    assert.deepEqual(c.injected.map(i=>i.name),['browserBridgeCollectPage','browserBridgeFindChallenge']);
    assert.equal(c.calls.length,0);
    const page=result.page;
    assert.equal(page.doi,'10.1002/adfm.202312345');
    assert.deepEqual(page.pdf,{url:'https://journal.example/doi/pdf/10.1002/adfm.202312345',hasQuery:true});
    assert.deepEqual(page.citation.citation_pdf_url,['https://journal.example/doi/pdf/10.1002/adfm.202312345']);
    assert.equal(page.citation['og:title'],undefined);
    assert.equal(page.citation.citation_reference.length,50);assert.equal(page.truncated,true);
    assert.deepEqual(page.supplementary.map(s=>[s.text,s.url,s.hasQuery]),[
        ['adfm202312345-sup-0001-SuppMat.pdf','https://journal.example/action/downloadSupplement',true],
        ['Supplementary information PDF','https://journal.example/suppdata/d0/py/d0py1.pdf',false],
        ['Peer Review File','https://static-content.example/esm/art%3A10.1038%2Fs1/MediaObjects/41467_2023_1_MOESM2_ESM.pdf',false],
        ['https://doi.org/10.1371/journal.pone.0115069.s001','https://doi.org/10.1371/journal.pone.0115069.s001',false],
        ['ZIP-Document','https://journal.example/2073-4360/12/4/875/s1',false],
        ['ZIP-Document, 1.2 MB','https://journal.example/article/10.3390/polym14132708/s1',false]]);
    assert.deepEqual(page.challengeMarkers,['cloudflare']);
    assert.ok(!JSON.stringify(result).includes('secret'));
});

test('read reports a page the browser does not let the extension read', async () => {
    const c=backgroundContext();
    c.browser.scripting={executeScript:async()=>{throw Error('Cannot access contents of the page');}};
    await assert.rejects(c.Zotero.BrowserBridge.execute({action:'read',tab_id:9}),/^Error: Connector could not read this page/);
});

test('an interstitial challenge page needs the user even with a detected translator', async () => {
    const c=tabPageContext({interstitial:true});
    const inspected=await c.Zotero.BrowserBridge.execute({action:'inspect',tab_id:9});
    assert.equal(inspected.tab.state,'needs_user_action');assert.deepEqual([...inspected.tab.challengeMarkers],['cloudflare']);
    const saved=await c.Zotero.BrowserBridge.execute({action:'save',tab_id:9,ready_timeout:0.5});
    assert.equal(saved.ok,false);assert.equal(saved.state,'needs_user_action');assert.equal(c.calls.length,0);
});

test('challenge words in an article title hold the page only when nothing was recognized', async () => {
    const inspect = async (title, info) => {
        const c = context();
        c.browser.tabs.get = async id => ({id, url: 'https://journal.example/article', status: 'complete', title});
        if (info) c.Zotero.Connector_Browser.getTabInfo = () => info;
        return (await c.Zotero.BrowserBridge.execute({action: 'inspect', tab_id: 1})).tab.state;
    };
    const article = 'CAPTCHA-based access denied pages: a security check | Journal of Tests';
    assert.equal(await inspect(article), 'ready');
    assert.equal(await inspect(article, {detectionDone: true, isPDF: true, translators: []}), 'ready');
    assert.equal(await inspect(article, {detectionDone: true, translators: []}), 'needs_user_action');
    // A title that is only a challenge page's own holds the page regardless.
    for (const title of ['Just a moment...', 'Just a moment…', 'Attention Required! | Cloudflare', 'Access Denied', 'Are you a robot?']) {
        assert.equal(await inspect(title), 'needs_user_action', title);
    }
});

test('a visible CAPTCHA holds a page only when no translator was detected', async () => {
    const beside=tabPageContext({widgets:[{token:'g-recaptcha'}]});
    const article=await beside.Zotero.BrowserBridge.execute({action:'inspect',tab_id:9});
    assert.equal(article.tab.state,'ready');assert.deepEqual([...article.tab.challengeMarkers],['recaptcha']);
    const hidden=tabPageContext({widgets:[{token:'iframe[src*="recaptcha"]',badge:true},{token:'h-captcha',width:0,height:0}]});
    hidden.Zotero.Connector_Browser.getTabInfo=()=>({translators:[],detectionDone:true});
    const quiet=await hidden.Zotero.BrowserBridge.execute({action:'inspect',tab_id:9});
    assert.equal(quiet.tab.state,'ready');assert.equal(quiet.tab.challengeMarkers,undefined);
    const alone=tabPageContext({widgets:[{token:'h-captcha'}]});
    alone.Zotero.Connector_Browser.getTabInfo=()=>({translators:[],detectionDone:true});
    const blocked=await alone.Zotero.BrowserBridge.execute({action:'inspect',tab_id:9});
    assert.equal(blocked.tab.state,'needs_user_action');assert.deepEqual([...blocked.tab.challengeMarkers],['hcaptcha']);
});

test('find counts a phrase in page text, including hidden panels, and returns short excerpts', async () => {
    const c=tabPageContext({text:[{value:'Results are shown in '},{value:'Movie S1 and Movie S2.'},{value:'var movie = "Movie S1";',script:true},
        ...Array.from({length:12},(_,i)=>({value:`Panel ${i} mentions movie s1 again.`}))]});
    const result=JSON.parse(JSON.stringify(await c.Zotero.BrowserBridge.execute({action:'find',tab_id:9,text:'Movie  S1'})));
    assert.equal(result.ok,true);assert.equal(result.count,13);assert.equal(result.excerpts.length,10);assert.equal(result.truncated,true);
    assert.match(result.excerpts[0],/^Results are shown in Movie S1 and Movie S2\./);
    assert.ok(result.excerpts.every(e=>e.length<=2+80*2+'movie s1'.length));
    assert.ok(!JSON.stringify(result).includes('var movie'));
});

test('close removes a tab or its window, and closes the last window only after reporting', async () => {
    const c=backgroundContext();
    const windows=[{id:2},{id:3}];c.windowTabs=[c.tab,{id:10}];
    c.browser.windows={getAll:async()=>windows,remove:async id=>{c.removedWindow=id;}};
    c.browser.tabs.query=async({windowId})=>windowId===2 ? c.windowTabs : [];
    const tab=await c.Zotero.BrowserBridge.execute({action:'close',tab_id:9});
    assert.equal(tab.ok,true);assert.equal(tab.tab.closed,true);assert.equal(c.removed,9);assert.equal(c.removedWindow,undefined);
    const win=await c.Zotero.BrowserBridge.execute({action:'close',tab_id:9,window:true});
    assert.equal(win.ok,true);assert.equal(c.removedWindow,2);assert.equal(win.window.tabCount,2);
    windows.pop();c.removed=c.removedWindow=undefined;
    const bridge=c.Zotero.BrowserBridge;
    for(const request of [{action:'close',tab_id:9,window:true},{action:'close',tab_id:9}]){
        if(!request.window)c.windowTabs=[c.tab];
        const last=await bridge.execute(request,'job-last');
        assert.equal(last.ok,true);assert.equal(last.browserClosing,true);assert.equal(last.tab.closed,false);
        // Nothing closes before the result is reported, and only for that job.
        assert.equal(c.removedWindow,undefined);assert.equal(c.removed,undefined);
        await bridge._runAfterReport('another-job');assert.equal(c.removedWindow,undefined);
        await bridge._runAfterReport('job-last');assert.equal(c.removedWindow,2);
        c.removedWindow=undefined;await bridge._runAfterReport('job-last');assert.equal(c.removedWindow,undefined);
    }
    c.windowTabs=[c.tab,{id:10}];
    assert.equal((await bridge.execute({action:'close',tab_id:9})).ok,true);assert.equal(c.removed,9);
});

function mockDownload(c, {mimeType='application/pdf', bytes=1234, status=200, head='%PDF-1.7', body, proof, headers={}}={}) {
    c.fetched=[];c.uploads=[];c.rules=[];c.keepAlive=0;c.pings=0;
    c.Zotero.Connector_Browser.setKeepServiceWorkerAlive=value=>c.keepAlive+=value?1:-1;
    c.browser.runtime={...c.browser.runtime,getPlatformInfo:async()=>{c.pings++;return {};}};
    c.Zotero.ItemSaver={_attachmentHeaders:async(url,tab)=>{c.fetched.push({url,tab:tab.id});return {Cookie:'browser-only'};}};
    c.Zotero.WebRequestIntercept={
        replaceHeadersDNR:async(url,headers,exact)=>{assert.equal(exact,true);c.rules.push(headers);return 7;},
        removeRuleDNR:async rule=>{assert.equal(rule,7);c.removedRule=true;}
    };
    let hash,size;
    c.fetch=async(url,options)=>{
        if (options.method!=='PUT') {
            c.signal=options.signal;
            assert.equal(options.credentials,'include');
            assert.equal(options.headers,undefined);
            hash=nodeCrypto.createHash('sha256');size=0;
            const data=Buffer.alloc(bytes);Buffer.from(head).copy(data);
            return new Response(body || data,{status,headers:mimeType?{'Content-Type':mimeType,...headers}:headers});
        }
        assert.equal(options.credentials,'omit');
        assert.equal(options.redirect,'error');
        assert.equal(c.removedRule,true);
        assert.ok(!JSON.stringify(options.headers).includes('browser-only'));
        const h=options.headers;
        assert.equal(h['X-Bridge-Body-SHA256'],sha256(options.body));
        assert.equal(h.Authorization,'Bridge '+hmac('t'.repeat(40),['zotero-browser-request','PUT',new URL(url).pathname,
            h['X-Bridge-Time'],h['X-Bridge-Nonce'],sha256(options.body)].join('\n')));
        c.uploads.push({url,headers:h,size:options.body.length});
        hash.update(options.body);size+=options.body.length;
        return brokerReply('t'.repeat(40),h,200,JSON.stringify({size,sha256:hash.copy().digest('hex')}),proof?{proof}:{});
    };
    c.Zotero.BrowserBridge._config={port:23120,token:'t'.repeat(40),client:'client-one'};
    return c;
}

function fetchContext(options) {
    return mockDownload(tabPageContext({meta:[['citation_pdf_url','https://journal.example/doi/pdf/10.1002/x?token=pdf-secret']],
        links:[['adfm202312345-sup-0001-SuppMat.docx','https://journal.example/action/downloadSupplement?doi=10.1002&file=adfm-sup-0001.docx'],
            ['Supplementary information PDF','https://journal.example/suppdata/d0/py/d0py1.pdf']]}),options);
}
const fetchJob=(c,request={candidate:0})=>c.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,...request},'job-1');

test('fetch signs and acknowledges ordered chunks without handing credentials to the broker', async () => {
    const bytes=2*1024*1024+1;
    const c=fetchContext({mimeType:'application/octet-stream',head:'PK\x03\x04',bytes});
    const result=await fetchJob(c);
    assert.equal(result.contentType,'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.deepEqual(c.fetched,[{url:'https://journal.example/action/downloadSupplement?doi=10.1002&file=adfm-sup-0001.docx',tab:9}]);
    assert.deepEqual(c.uploads.map(u=>u.url.split('/files/')[1]),['job-1/0','job-1/1048576','job-1/2097152']);
    assert.deepEqual(c.uploads.map(u=>u.size),[1048576,1048576,1]);
    assert.equal(c.uploads[0].headers['X-Bridge-Client'],'client-one');
    assert.equal(result.name,'adfm202312345-sup-0001-SuppMat.docx');
    assert.equal(result.size,bytes);assert.equal(c.keepAlive,0);
    assert.equal(result.source.hasQuery,true);assert.ok(!JSON.stringify(result).includes('doi='));
    await assert.rejects(fetchJob(fetchContext({proof:'wrong'})),/could not complete/);
});

test('fetch rejects login and error pages, empty or partial replies and executables', async () => {
    for (const options of [{head:'\uFEFF <!-- hello --> <html><form>'},{head:'<title>Login</title>'},
        {head:'<?xml version="1.0"?><Error><Code>AccessDenied'}, {head:'{"error":"denied"}'},
        {head:'please sign in'}, {head:'\x7fELF'}, {head:'MZ'}, {head:'',bytes:0}, {status:206},
        {mimeType:'text/html',head:'sign in'}]) {
        const c=fetchContext(options);
        await assert.rejects(fetchJob(c),/page|empty|executable|HTTP 206/);
        assert.equal(c.uploads.length,0);assert.equal(c.keepAlive,0);
    }
    const split=new ReadableStream({start(r){for(const part of ['  <ht','ml>'])r.enqueue(Buffer.from(part));r.close();}});
    await assert.rejects(fetchJob(fetchContext({body:split})),/page/);
    await assert.rejects(fetchJob(fetchContext({status:403})),/HTTP 403/);
    const mismatch=fetchContext({headers:{'Content-Length':'12'}});
    await assert.rejects(fetchJob(mismatch),/incomplete file/);
    await assert.rejects(fetchJob(fetchContext(),{candidate:2}),/no such file/);
});

test('an idle fetch aborts the response and releases the worker',async()=>{
    const c=fetchContext({body:new ReadableStream()});
    const job=fetchJob(c);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(c.keepAlive,1);
    // The job pings an extension API itself, since the shared keep-alive stops after an hour.
    const ping=c.intervals.find(Boolean);
    assert.equal(ping?.ms,20000);ping.callback();assert.equal(c.pings,1);
    c.timers.find(Boolean)();
    await assert.rejects(job,/stalled/);
    assert.equal(c.signal.aborted,true);
    assert.equal(c.keepAlive,0);
    assert.equal(c.intervals.find(Boolean),undefined);
});

test('candidate formats are open, names ignore query strings, and citation PDFs need a signature',async()=>{
    for (const [name,type,head] of [['model.oddtype','','data'],['run.R','text/plain','print(1)'],
        ['demo.py','application/octet-stream','#!/usr/bin/python'],['movie.mp4','video/mp4','ftyp'],
        ['input.tar.gz','application/x-gzip','archive'],['raw.json','application/json','{"time":42}']]) {
        const c=fetchContext({mimeType:type,head});
        c.document=fakeDocument({links:[['Supplementary data','https://files.example/'+name+'?key=secret.zip']]});
        const result=await fetchJob(c);
        assert.equal(result.name,name);assert.ok(!JSON.stringify(result).includes('secret'));
    }
    const c=fetchContext({mimeType:'',head:'data'});
    c.document=fakeDocument({links:[['Supplementary data','https://files.example/data?key=secret.zip']]});
    assert.equal((await fetchJob(c)).name,'supplementary.bin');
    c.document=fakeDocument({links:[['Supplementary data','https://files.example/data.lnk']]});
    await assert.rejects(fetchJob(c),/shortcut/);
    for(const mimeType of ['application/octet-stream','']){
        const pdf=fetchContext({mimeType});
        const result=await fetchJob(pdf,{pdf:true});
        assert.equal(result.contentType,'application/pdf');assert.equal(result.name,'article.pdf');
        assert.ok(!JSON.stringify(result).includes('secret'));
    }
    await assert.rejects(fetchJob(fetchContext({head:'%PDF',bytes:4}),{pdf:true}),/expected PDF/);
});

test('find lists the links that hold the phrase, and fetch takes one of them', async () => {
    const links=[['Figure S1 (download PDF)','https://files.example/esm/MediaObjects/10544_2013_9808_Fig1.pdf?token=secret'],
        ['Figure S2 (download PDF)','https://files.example/esm/MediaObjects/10544_2013_9808_Fig2.pdf'],
        ['Figure S2 (download PDF)','https://files.example/esm/MediaObjects/10544_2013_9808_Fig2.pdf'],
        ['Jump to Figure S1','https://journal.example/doi/10.1002/adfm.202312345#fig-s1'],['Next article','https://journal.example/doi/10.1002/next'],
        ['Data set','https://files.example/esm/figure s9/data.zip'],['Figure S3','javascript:void(0)']];
    const c=fetchContext({head:'%PDF-1.7'});c.document=fakeDocument({links,text:[{value:'See Figure S1 and Figure S2.'}]});
    const found=JSON.parse(JSON.stringify(await c.Zotero.BrowserBridge.execute({action:'find',tab_id:9,text:'figure  s'})));
    assert.equal(found.count,2);
    assert.deepEqual(found.links,[{text:'Figure S1 (download PDF)',url:'https://files.example/esm/MediaObjects/10544_2013_9808_Fig1.pdf',hasQuery:true},
        {text:'Figure S2 (download PDF)',url:'https://files.example/esm/MediaObjects/10544_2013_9808_Fig2.pdf',hasQuery:false},
        {text:'Data set',url:'https://files.example/esm/figure%20s9/data.zip',hasQuery:false}]);
    assert.equal(found.linksTruncated,false);assert.ok(!JSON.stringify(found).includes('secret'));
    // read's pattern knows none of these links, and the same phrase and index reach the file.
    assert.deepEqual((await c.Zotero.BrowserBridge.execute({action:'read',tab_id:9})).page.supplementary.length,0);
    const result=await c.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,text:'Figure S',candidate:0},'job-find');
    assert.equal(result.ok,true);assert.equal(c.fetched[0].url,links[0][1]);
    assert.equal(result.name,'10544_2013_9808_Fig1.pdf');
    await assert.rejects(c.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,text:'Figure S',candidate:3},'job-find'),/no such file/);
    await assert.rejects(c.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,candidate:0},'job-find'),/no such file/);
    const many=tabPageContext({links:Array.from({length:12},(_,i)=>['Video S'+i,'https://files.example/v/'+i])});
    const capped=await many.Zotero.BrowserBridge.execute({action:'find',tab_id:9,text:'Video S'});
    assert.equal(capped.links.length,10);assert.equal(capped.linksTruncated,true);
});

test('fetch takes a type the server names its own way by the extension and the first bytes', async () => {
    // Candidate 0 is a .docx by its link text, served here as Elsevier serves one.
    const zip='PK\x03\x04\x14\x00\x06\x00';
    const c=fetchContext({mimeType:'application/word',head:zip});
    const result=await c.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,candidate:0},'job-word');
    assert.equal(result.ok,true);assert.equal(result.contentType,'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.equal(result.name,'adfm202312345-sup-0001-SuppMat.docx');
    // A ZIP container behind a link without an extension is kept as an archive.
    const bare=fetchContext({mimeType:'application/octet-stream',head:zip});
    bare.document=fakeDocument({links:[['Supplementary ZIP-Document','https://journal.example/2073-4360/12/4/875/s1']]});
    const archive=await bare.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,candidate:0},'job-zip');
    assert.equal(archive.contentType,'application/zip');assert.equal(archive.name,'supplementary.zip');
    // A ZIP-based type that the server declares stays that type when the link names no file,
    // also behind a PLOS DOI, whose ".s001" ending is no file extension.
    const sheetType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    for(const [href,type,name] of [['https://files.example/ndownloader/files/12345',sheetType,'supplementary.xlsx'],
            ['https://doi.org/10.1371/journal.pone.0115069.s001',result.contentType,'supplementary.docx']]){
        const typed=fetchContext({mimeType:type,head:zip});
        typed.document=fakeDocument({links:[['Supplementary file',href]]});
        const file=await fetchJob(typed);
        assert.equal(file.contentType,type);assert.equal(file.name,name);
    }
});

test('a URL opens in an inactive tab unless the request asks for the foreground', async () => {
    for(const [request,active] of [[{action:'open',url:'https://journal.example/article'},false],
            [{action:'open',url:'https://journal.example/article',background:true},false],
            [{action:'open',url:'https://journal.example/article',background:false},true]]){
        const c=backgroundContext();
        await c.Zotero.BrowserBridge.execute(request);
        assert.equal(c.openOptions.active,active);
    }
});

test('broker requests are signed without the token and need the broker proof', async () => {
    const c=context();const token='p'.repeat(40);const config={port:23120,token,client:'client-one'};const sent=[];
    c.fetch=async(url,options)=>{sent.push({url,options});return brokerReply(token,options.headers,200,'{"protocol":2}');};
    const result=await c.Zotero.BrowserBridge.request(config,'/poll',{client:'client-one'});
    assert.equal(result.protocol,2);
    const h=sent[0].options.headers;const body='{"client":"client-one"}';
    assert.ok(!JSON.stringify(sent).includes(token));assert.equal(h['X-Bridge-Body-SHA256'],sha256(body));
    assert.equal(h.Authorization,'Bridge '+hmac(token,['zotero-browser-request','POST','/poll',h['X-Bridge-Time'],h['X-Bridge-Nonce'],sha256(body)].join('\n')));
    for(const proof of [null,'0'.repeat(64),hmac('i'.repeat(40),'anything')]){
        c.fetch=async(url,options)=>brokerReply(token,options.headers,200,'{"job":{"id":"x"}}',{proof});
        await assert.rejects(c.Zotero.BrowserBridge.request(config,'/poll',{client:'client-one'}),/not from the paired broker/);
    }
    // A reply made for an earlier nonce does not count either.
    let previous;c.fetch=async(url,options)=>{const reply=previous ?? brokerReply(token,options.headers,200,'{}');previous=reply;return reply;};
    await c.Zotero.BrowserBridge.request(config,'/status');
    await assert.rejects(c.Zotero.BrowserBridge.request(config,'/status'),/not from the paired broker/);
});

test('returned text and referrers do not carry query strings', async () => {
    const c=tabPageContext({url:'https://journal.example/doi/10.1/x?session=tabsecret',
        meta:[['citation_title','See https://journal.example/x?token=metasecret for data'],['citation_pdf_url','https://cdn.example/p.pdf?sig='+'s'.repeat(1000)]],
        links:[['https://files.example/supplementary/data.zip?auth=linksecret','https://files.example/supplementary/data.zip?auth=linksecret']],
        text:[{value:'Download from https://files.example/supplementary/data.zip?auth=textsecret now'}]});
    const read=JSON.parse(JSON.stringify(await c.Zotero.BrowserBridge.execute({action:'read',tab_id:9})));
    assert.equal(read.page.supplementary[0].text,'https://files.example/supplementary/data.zip');
    assert.equal(read.page.citation.citation_title[0],'See https://journal.example/x for data');
    const found=JSON.parse(JSON.stringify(await c.Zotero.BrowserBridge.execute({action:'find',tab_id:9,text:'download'})));
    assert.match(found.excerpts[0],/https:\/\/files\.example\/supplementary\/data\.zip now/);
    assert.ok(!/secret/.test(JSON.stringify([read,found])));
    // fetch sends another site only the page's origin, and the PDF URL whole.
    c.tab.url='https://journal.example/doi/10.1/x?session=tabsecret';
    mockDownload(c);
    await c.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,candidate:0},'job');
    await c.Zotero.BrowserBridge.execute({action:'fetch',tab_id:9,pdf:true},'job2');
    assert.equal(c.rules[0][0].value,'https://journal.example/');
    assert.equal(c.fetched[1].url,'https://cdn.example/p.pdf?sig='+'s'.repeat(1000));
});

test('an unknown tab ID is reported as such', async () => {
    const c=context();c.browser.tabs.get=async()=>{throw Error('No tab with id: 5.');};
    await assert.rejects(c.Zotero.BrowserBridge.execute({action:'read',tab_id:5}),/^Error: Select an open tab; no tab has this ID/);
});

test('reload restarts the Connector only after its result is reported', async () => {
    const c=context();let reloaded=0;
    c.browser.runtime={reload:()=>{reloaded++;},getManifest:()=>({version:'5.0.999'})};
    const bridge=c.Zotero.BrowserBridge;
    const result=await bridge.execute({action:'reload'},'job-reload');
    assert.equal(result.ok,true);assert.equal(result.reloading,true);assert.equal(reloaded,0);
    await bridge._runAfterReport('job-reload');assert.equal(reloaded,1);
});

test('batch defers multiple-item selectors before invoking a save', async () => {
    const c=backgroundContext();
    c.Zotero.Connector_Browser.getTabInfo=()=>({detectionDone:true,translators:[{label:'Search results',itemType:'multiple'}]});
    const result=await c.Zotero.BrowserBridge.execute({...backgroundSave,defer_user_action:true});
    assert.equal(result.state,'needs_user_action');assert.equal(c.calls.length,0);assert.equal(c.removed,undefined);
});

test('destination uses the completed save session and confirms final library', async () => {
    const c=backgroundContext();c.selected.targets.push({id:'L5',filesEditable:true});
    const calls=[];
    c.Zotero.Connector.callMethod=async(method,data)=>{
        calls.push(method);
        if(method==='updateSession') {
            assert.equal(c.calls.length,1);assert.equal(data.sessionID,'session');assert.equal(data.target,'L5');
            c.selected={...c.selected,libraryID:5,libraryName:'Destination'};
        }
        return c.selected;
    };
    const r=await c.Zotero.BrowserBridge.execute({...backgroundSave,destination:'L5'});
    assert.equal(r.ok,true);assert.equal(r.target,'L5');assert.equal(r.libraryID,5);
    assert.equal(r.destinationApplied,true);assert.equal(r.tab.closed,true);
    assert.equal(calls.filter(x=>x==='updateSession').length,1);
});
test('destination failure preserves the receipt and tab', async () => {
    const c=backgroundContext();c.selected.targets.push({id:'L5',filesEditable:true});
    c.Zotero.Connector.callMethod=async method=>{if(method==='updateSession')throw Error('failed');return c.selected;};
    const r=await c.Zotero.BrowserBridge.execute({...backgroundSave,destination:'L5'});
    assert.equal(r.ok,false);assert.equal(r.destinationApplied,false);assert.equal(r.desktopSaved,true);
    assert.equal(r.sessionID,'session');assert.equal(c.removed,undefined);
});
test('invalid destination is rejected before saving', async () => {
    const c=backgroundContext();
    await assert.rejects(c.Zotero.BrowserBridge.execute({...backgroundSave,destination:'L99'}),/writable destination/);
    assert.equal(c.calls.length,0);assert.equal(c.openOptions,undefined);
});
test('destination does not move a reused save session', async () => {
    const c=backgroundContext();c.selected.targets.push({id:'L5',filesEditable:true});c.receipt.sessionReused=true;
    const r=await c.Zotero.BrowserBridge.execute({...backgroundSave,destination:'L5'});
    assert.equal(r.ok,false);assert.equal(r.destinationApplied,false);assert.equal(c.removed,undefined);
});


test('save waits past an empty detection result for a late translator', async () => {
    const c = context(); let ticks = 0;
    c.setTimeout = (callback, ms) => {if (ms >= 60000) return; ticks++;callback();};
    c.Zotero.Connector_Browser.getTabInfo = () => ({detectionDone:true,
        translators:ticks >= 4 ? [{label:'Late translator'}] : []});
    const result = await c.Zotero.BrowserBridge.execute({action:'save',tab_id:1,ready_timeout:2});
    assert.equal(result.ok,true);assert.equal(c.calls.length,1);assert.equal(ticks,4);
});
test('exhausted translator wait reports loading without saving or demanding user action', async () => {
    const c = context(); let ticks = 0;
    c.setTimeout = (callback, ms) => {if (ms >= 60000) return; ticks++;callback();};
    c.Zotero.Connector_Browser.getTabInfo = () => ({detectionDone:true,translators:[]});
    const result = await c.Zotero.BrowserBridge.execute({action:'save',tab_id:1,ready_timeout:0.5});
    assert.equal(result.ok,false);assert.equal(result.state,'loading');
    assert.equal(result.waitingFor,'translator');assert.equal(c.calls.length,0);assert.equal(ticks,2);
});
test('opening a detected page does not wait for a publication translator', async () => {
    const c=context();let ticks=0;
    c.setTimeout=(callback,ms)=>{if(ms>=60000)return;ticks++;callback();};
    c.browser.tabs.create=async()=>({id:9});
    c.Zotero.Connector_Browser.getTabInfo=()=>({detectionDone:true,translators:[]});
    const result=await c.Zotero.BrowserBridge.execute({action:'open',url:'https://journal.example/article'});
    assert.equal(result.ok,true);assert.equal(ticks,0);
});


test('a page whose first navigation has not committed is reported as loading, not as an unknown outcome', async () => {
    // Chromium gives a new tab an empty URL until its first navigation commits.
    for(const action of ['open','save']){
        const c=context();
        c.browser.tabs.create=async()=>({id:9,url:''});
        c.browser.tabs.get=async id=>({id,url:'',pendingUrl:'https://doi.org/10.3390/x',status:'loading',title:'doi.org'});
        const result=await c.Zotero.BrowserBridge.execute({action,url:'https://doi.org/10.3390/x',ready_timeout:0.5});
        assert.equal(result.tab.state,'loading');assert.equal(result.tab.url,null);
        assert.equal(result.tab.id,9);assert.equal(result.tab.createdByRequest,true);
        assert.equal(result.ok,action==='open');assert.equal(result.cause,undefined);
        assert.equal(c.calls.length,0);assert.equal(c.logged.length,0);
    }
    const c=context();
    c.browser.tabs.get=async id=>({id,url:'',status:'loading'});
    await assert.rejects(c.Zotero.BrowserBridge.execute({action:'save',tab_id:9,ready_timeout:0.5}),/Select an HTTP\(S\) publication tab/);
});

test('challenge appearing during the final target check prevents saving', async () => {
    const c = context(); let checks = 0; let title = 'Paper';
    c.browser.tabs.get = async id => ({id, url:'https://journal.example/article', status:'complete', title});
    c.Zotero.Connector.callMethod = async () => {
        if (++checks === 2) title = 'Just a moment...';
        return c.selected;
    };
    const result = await c.Zotero.BrowserBridge.execute({action:'save', tab_id:1, ready_timeout:0.5});
    assert.equal(c.calls.length, 0, 'toolbar save must not run while challenge is active');
    assert.equal(result.ok, false);
    assert.equal(result.state, 'needs_user_action');
});

test('detection reset during the final target check prevents saving', async () => {
    const c = context(); let checks = 0; let detecting = false;
    c.Zotero.Connector.callMethod = async () => {
        if (++checks === 2) detecting = true;
        return c.selected;
    };
    c.Zotero.Connector_Browser.getTabInfo = () => detecting
        ? {detectionDone:false, translators:[]} : {detectionDone:true, translators:[{label:'Fixture'}]};
    const result = await c.Zotero.BrowserBridge.execute({action:'save', tab_id:1});
    assert.equal(c.calls.length, 0);
    assert.equal(result.ok, false);
    assert.equal(result.state, 'loading');
});

function pageContext(translated) {
    const c = context(); c.messages = [];
    Object.assign(c.Zotero, {
        Messaging:{sendMessage:async(...args)=>{c.messages.push(args);}},
        Inject:{checkActionToServer:async()=>true},
        Utilities:{randomString:()=> 'fresh-session'},
        Promise:{delay:async()=>{}},debug(){},logError(){},
        RemoteTranslate:{translate:async()=>({items:translated})}
    });
    c.document={location:{href:'https://journal.example/article'}};
    vm.runInContext(fs.readFileSync(path.join(root,'src/common/inject/pageSaving.js'),'utf8'),c);
    const page=c.Zotero.PageSaving;
    page.translators=[{translatorID:'t',label:'Fixture',itemType:'journalArticle'}];
    return {c, page};
}
test('an empty CLI translation fails before saving and clears the page session', async () => {
    const {c, page} = pageContext([]);
    await assert.rejects(page.onTranslate('t',{cliSave:true}), error => error.code === 'no_items');
    assert.deepEqual(Object.keys(page.sessionDetails), []);
    assert.ok(c.messages.some(([name, args]) => name === 'progressWindow.done' && args[0] === false));
});
test('a CLI save translates again instead of reopening an empty toolbar session', async () => {
    const {c, page} = pageContext([]);
    page.sessionDetails = {id:'empty-session', url:'https://journal.example/article', translatorID:'t', items:[]};
    await assert.rejects(page.onTranslate('t',{cliSave:true}), error => error.code === 'no_items');
    assert.ok(!c.messages.some(([name, args]) => name === 'progressWindow.show' && args[0] === 'empty-session'));
    assert.ok(c.messages.some(([name, args]) => name === 'progressWindow.show' && args[0] === 'fresh-session'));
});
test('an empty toolbar translation keeps the upstream completed session', async () => {
    const {page} = pageContext([]);
    let saved;
    page.translateAndSave = async function() { this.sessionDetails.items = []; saved = true; return []; };
    await page.onTranslate('t',{});
    assert.equal(saved, true);
    assert.equal(page.sessionDetails.id, 'fresh-session');
});
test('a failed CLI PDF translation saves no webpage item and reports the HTTP status', async () => {
    const {c, page} = pageContext([]);
    c.Zotero.RemoteTranslate.translate = async () => {
        throw new Error('HTTP request to https://journal.example/citation rejected with status 403');
    };
    let webpage = false;
    page.saveAsWebpage = async () => { webpage = true; };
    await assert.rejects(page.onTranslate('t',{cliSave:true,requirePdf:true,fallbackOnFailure:true}),
        error => error.code === 'translator_failed' && error.httpStatus === 403);
    assert.equal(webpage, false);
    assert.deepEqual(Object.keys(page.sessionDetails), []);
});
test('a failed CLI translation without a PDF requirement keeps the webpage fallback', async () => {
    const {c, page} = pageContext([]);
    c.Zotero.RemoteTranslate.translate = async () => { throw new Error('translator failed'); };
    c.Zotero.getString = name => name;
    let webpage = false;
    page.saveAsWebpage = async () => { webpage = true; };
    await page.onTranslate('t',{cliSave:true,requirePdf:false,fallbackOnFailure:true});
    assert.equal(webpage, true);
});
test('a refused translator request is reported as a stopping state that keeps the created tab', async () => {
    const c=backgroundContext();
    c.Zotero.Connector_Browser.onZoteroButtonElementClick=async(_tab,options)=>{
        assert.equal(options.requirePdf,true);
        const e=Error('HTTP request rejected with status 429');e.code='translator_failed';e.httpStatus=429;throw e;
    };
    const result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(result.ok,false);assert.equal(result.state,'translator_failed');assert.equal(result.httpStatus,429);
    assert.equal(result.desktopSaved,false);assert.match(result.error,/HTTP 429/);
    assert.equal(result.tab.id,9);assert.equal(result.tab.closed,false);assert.equal(c.removed,undefined);
});
test('no items is reported as a retryable state that keeps the created tab', async () => {
    const c=backgroundContext();
    c.Zotero.Connector_Browser.onZoteroButtonElementClick=async()=>{const e=Error('Connector translator returned no items');e.code='no_items';throw e;};
    const result=await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(result.ok,false);assert.equal(result.state,'no_items');assert.equal(result.desktopSaved,false);
    assert.equal(result.tab.id,9);assert.equal(result.tab.closed,false);assert.equal(c.removed,undefined);
});
test('receipts state whether the page session was reused', async () => {
    const c=context();
    assert.equal((await c.Zotero.BrowserBridge.execute({action:'save',tab_id:1})).sessionReused,false);
    c.receipt.sessionReused=true;
    assert.equal((await c.Zotero.BrowserBridge.execute({action:'save',tab_id:1})).sessionReused,true);
});

// The polling loop against a fake broker and extension storage. Each pass ends
// in a one-second sleep, which runs at once until `passes` have gone by; the
// loop then stays parked in that sleep, and `c.parked` resolves.
function loopContext({passes = 3, stored = {}} = {}) {
    const c = context();
    const token = 'k'.repeat(40);
    const plain = value => JSON.parse(JSON.stringify(value));
    c.store = {browserBridge: {enabled: true, port: 23120, token, client: 'client-one'}, ...stored};
    c.events = []; c.jobs = []; c.reported = []; c.brokerID = 'broker-one'; c.protocol = 2;
    c.browser.storage = {local: {
        get: async keys => plain(Object.fromEntries([...keys].filter(key => key in c.store).map(key => [key, c.store[key]]))),
        set: async values => {
            for (const [key, value] of Object.entries(plain(values))) { c.store[key] = value; c.events.push(['set', key, value]); }
        },
        remove: async key => { delete c.store[key]; c.events.push(['remove', key]); }
    }};
    // Returns a status and a body, and optionally the token that signs the reply.
    c.reply = (method, path, body) => {
        if (method === 'GET' && path === '/status') return [200, {protocol: 2, brokerID: c.brokerID, connected: true, jobs: 0}];
        if (path === '/poll') return [200, {protocol: c.protocol, brokerID: c.brokerID, job: c.jobs.shift() || null}];
        if (path.startsWith('/jobs/')) { c.reported.push({id: path.slice(6), ...body}); return [200, {}]; }
        return [404, {error: 'Unknown bridge endpoint'}];
    };
    c.fetch = async (url, options) => {
        const path = new URL(url).pathname;
        const body = options.body === undefined ? undefined : JSON.parse(Buffer.from(options.body).toString());
        c.events.push([options.method, path, body, options.headers['X-Bridge-Nonce']]);
        const [status, data, signer = token] = c.reply(options.method, path, body);
        return brokerReply(signer, options.headers, status, JSON.stringify(data));
    };
    const bridge = c.Zotero.BrowserBridge, execute = bridge.execute.bind(bridge);
    bridge.execute = (request, id) => { c.events.push(['execute', id]); return (c.execute || execute)(request, id); };
    let turns = 0;
    c.parked = new Promise(resolve => {
        c.setTimeout = (callback, ms) => { if (ms >= 60000) return; if (ms !== 1000 || ++turns < passes) callback(); else resolve(); };
    });
    c.run = async () => { bridge.start(); await c.parked; return c.trace(); };
    c.trace = () => c.events.map(([kind, name, value]) => kind === 'set' ? `set ${name}${value.result ? '+result' : ''}`
        : name === undefined ? kind : `${kind} ${name}`);
    return c;
}
const idlePass = ['GET /status', 'POST /poll'];

const settle = async () => { for (let n = 0; n < 20; n++) await new Promise(resolve => setImmediate(resolve)); };

test('an unpaired, disabled or malformed pairing sends nothing and waits for the pairing to change', async () => {
    const paired = {enabled: true, port: 23120, token: 'k'.repeat(40), client: 'client-one'};
    for (const browserBridge of [undefined, {...paired, enabled: false}, {...paired, token: 'short'},
            {...paired, token: 'k'.repeat(39) + ' '}, {...paired, port: 0}, {...paired, port: '23120'}]) {
        const c = loopContext({passes: 1, stored: {browserBridge}});
        let reads = 0; const get = c.browser.storage.local.get;
        c.browser.storage.local.get = keys => { reads++; return get(keys); };
        c.jobs.push({id: 'job-1', request: {action: 'tabs'}});
        c.Zotero.BrowserBridge.start();
        await settle();
        // One read, then no timer and no further read until the pairing changes.
        assert.deepEqual(c.trace(), []); assert.equal(reads, 1);
        c.Zotero.BrowserBridge._onStorageChanged({browserBridgePending: {}}, 'local');
        c.Zotero.BrowserBridge._onStorageChanged({browserBridge: {}}, 'sync');
        await settle();
        assert.equal(reads, 1);
        c.store.browserBridge = paired;
        c.Zotero.BrowserBridge._onStorageChanged({browserBridge: {newValue: paired}}, 'local');
        await c.parked;
        assert.equal(reads, 2);
        assert.deepEqual(c.trace().slice(0, 3), ['GET /status', 'POST /poll', 'set browserBridgePending']);
    }
});

test('a pairing change between the read and the wait is not missed', async () => {
    const paired = {enabled: true, port: 23120, token: 'k'.repeat(40), client: 'client-one'};
    const c = loopContext({passes: 1, stored: {browserBridge: {...paired, enabled: false}}});
    const get = c.browser.storage.local.get;
    let first = true;
    c.browser.storage.local.get = async keys => {
        const value = await get(keys);
        if (first) { first = false; c.store.browserBridge = paired; c.Zotero.BrowserBridge._onStorageChanged({browserBridge: {}}, 'local'); }
        return value;
    };
    c.Zotero.BrowserBridge.start();
    await c.parked;
    assert.deepEqual(c.trace(), idlePass);
});

test('the job loop stores a claimed job before running it and reports its result once', async () => {
    const c = loopContext({passes: 3});
    c.jobs.push({id: 'job-1', request: {action: 'tabs'}});
    assert.deepEqual(await c.run(), [...idlePass, 'set browserBridgePending', 'execute job-1', 'set browserBridgePending+result',
        'GET /status', 'POST /jobs/job-1', 'remove browserBridgePending', 'POST /poll', ...idlePass]);
    // The stored claim names the broker, so a later worker can tell whose job it was.
    assert.deepEqual(c.events.find(([kind]) => kind === 'set')[2], {id: 'job-1', brokerID: 'broker-one'});
    assert.equal(c.reported.length, 1);
    assert.equal(c.reported[0].client, 'client-one');
    assert.deepEqual(c.reported[0].result, {ok: true, tabs: [{id: 1, title: 'Paper', url: 'https://journal.example/article'}]});
    assert.ok(c.events.filter(([, path]) => path === '/poll').every(([, , body]) => body.client === 'client-one'));
    assert.equal(c.store.browserBridgePending, undefined);
});

test('a result the broker did not acknowledge is sent again without repeating the job', async () => {
    const c = loopContext({passes: 4});
    c.jobs.push({id: 'job-r', request: {action: 'reload'}});
    c.browser.runtime = {reload: () => c.events.push(['reload']), getManifest: () => ({version: '5.0.999'})};
    const reply = c.reply; let refusals = 1;
    c.reply = (method, path, body) => path === '/jobs/job-r' && refusals-- > 0 ? [500, {error: 'unavailable'}] : reply(method, path, body);
    // The refused pass ends without polling, and the action that follows the
    // report, here the Connector's reload, waits for the acknowledgement.
    assert.deepEqual(await c.run(), [...idlePass, 'set browserBridgePending', 'execute job-r', 'set browserBridgePending+result',
        'GET /status', 'POST /jobs/job-r',
        'GET /status', 'POST /jobs/job-r', 'remove browserBridgePending', 'reload', 'POST /poll', ...idlePass]);
    assert.equal(c.reported.length, 1);
    assert.equal(c.reported[0].result.reloading, true);
});

test('a job interrupted by a worker restart is reported as unknown or as stored, and never run again', async () => {
    const interrupted = loopContext({passes: 2, stored: {browserBridgePending: {id: 'job-9', brokerID: 'broker-one'}}});
    assert.deepEqual(await interrupted.run(), ['GET /status', 'POST /jobs/job-9', 'remove browserBridgePending', 'POST /poll', ...idlePass]);
    assert.equal(interrupted.reported[0].result.ok, false);
    assert.match(interrupted.reported[0].result.error, /^Connector restarted during this save; outcome unknown/);
    const receipt = {ok: true, sessionID: 'session', desktopSaved: true};
    const finished = loopContext({passes: 2, stored: {browserBridgePending: {id: 'job-9', brokerID: 'broker-one', result: receipt}}});
    assert.ok(!(await finished.run()).some(event => event.startsWith('execute')));
    assert.deepEqual(finished.reported, [{id: 'job-9', client: 'client-one', result: receipt}]);
});

test('a receipt held for a broker that has restarted is set aside instead of sent', async () => {
    const pending = {id: 'job-9', brokerID: 'broker-zero', result: {ok: true, sessionID: 'session'}};
    const c = loopContext({passes: 2, stored: {browserBridgePending: pending}});
    assert.deepEqual(await c.run(), ['GET /status', 'set browserBridgeLostReceipt+result', 'remove browserBridgePending', 'POST /poll', ...idlePass]);
    assert.deepEqual(c.store.browserBridgeLostReceipt, pending);
    assert.deepEqual(c.reported, []);
});

test('a job from another protocol or without the broker proof is not run', async () => {
    const old = loopContext({passes: 2}); old.protocol = 1;
    old.jobs.push({id: 'job-1', request: {action: 'tabs'}});
    assert.deepEqual(await old.run(), [...idlePass, ...idlePass]);
    assert.equal(old.store.browserBridgePending, undefined);
    // A process on the broker's port that lacks the token can sign nothing.
    for (const forged of ['/poll', '/status']) {
        const c = loopContext({passes: 1});
        const reply = c.reply;
        c.reply = (method, path, body) => path === forged
            ? [200, {protocol: 2, brokerID: c.brokerID, job: {id: 'forged', request: {action: 'tabs'}}}, 'i'.repeat(40)] : reply(method, path, body);
        assert.deepEqual(await c.run(), forged === '/poll' ? idlePass : ['GET /status']);
        assert.equal(c.store.browserBridgePending, undefined);
    }
});

test('an idle loop polls on every pass with a fresh nonce, which keeps the broker connected', async () => {
    const c = loopContext({passes: 4});
    assert.deepEqual(await c.run(), [...idlePass, ...idlePass, ...idlePass, ...idlePass]);
    assert.equal(new Set(c.events.map(event => event[3])).size, 8);
});

test('a running job holds the loop, so nothing is polled until its result is stored', async () => {
    const c = loopContext({passes: 2});
    c.jobs.push({id: 'job-slow', request: {action: 'save', tab_id: 1}});
    const started = new Promise(resolve => { c.execute = () => new Promise(finish => { c.finish = finish; resolve(); }); });
    c.Zotero.BrowserBridge.start();
    await started;
    const claimed = c.trace();
    for (let n = 0; n < 20; n++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(c.trace(), claimed);
    assert.deepEqual(claimed, [...idlePass, 'set browserBridgePending', 'execute job-slow']);
    c.finish({ok: true, sessionID: 'session'});
    await c.parked;
    assert.deepEqual(c.trace().slice(claimed.length), ['set browserBridgePending+result',
        'GET /status', 'POST /jobs/job-slow', 'remove browserBridgePending', 'POST /poll']);
});

test('a job that never settles ends at the deadline as unknown and keeps its tab', async () => {
    for (const [request, tab] of [[backgroundSave, {id: 9, createdByRequest: true, closed: false}],
            [{action: 'save', tab_id: 9}, {id: 9, createdByRequest: false, closed: false}], [{action: 'tabs'}, undefined]]) {
        const c = backgroundContext();
        c.Zotero.Connector_Browser.onZoteroButtonElementClick = () => new Promise(() => {});
        c.browser.tabs.query = () => new Promise(() => {});
        const running = c.Zotero.BrowserBridge.execute(request);
        for (let n = 0; n < 20; n++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(c.timers.filter(Boolean).length, 1);
        c.timers.find(Boolean)();
        const result = JSON.parse(JSON.stringify(await running));
        assert.equal(result.ok, false); assert.equal(result.state, 'outcome_unknown');
        assert.match(result.error, /^Connector stopped waiting for this job after 10 minutes/);
        assert.deepEqual(result.tab, tab);
        assert.equal(c.removed, undefined);
    }
    // A settled job clears its deadline.
    const c = context();
    await c.Zotero.BrowserBridge.execute({action: 'tabs'});
    assert.deepEqual(c.timers, [null]);
});

test('a receipt the broker refuses is set aside so the loop polls on', async () => {
    const pending = {id: 'job-9', brokerID: 'broker-one', result: {ok: true, sessionID: 'session'}};
    const c = loopContext({passes: 2, stored: {browserBridgePending: pending}});
    c.browser.runtime = {reload: () => c.events.push(['reload'])};
    c.Zotero.BrowserBridge._afterReport = {jobId: 'job-9', run: () => c.events.push(['reload'])};
    const reply = c.reply;
    c.reply = (method, path, body) => path === '/jobs/job-9' ? [400, {error: 'Conflicting result for completed job'}] : reply(method, path, body);
    assert.deepEqual(await c.run(), ['GET /status', 'POST /jobs/job-9', 'set browserBridgeLostReceipt+result',
        'remove browserBridgePending', 'POST /poll', ...idlePass]);
    assert.deepEqual(c.store.browserBridgeLostReceipt, pending);
});

test('a failed job reports its own instruction, or a fixed message in place of anything else', async () => {
    const instruction = 'Select L1 in Zotero first (currently L4); no save was started';
    const fixed = 'Browser save failed; inspect Connector progress and Zotero before retrying';
    for (const [thrown, expected, cause] of [[Error(instruction), instruction, undefined],
            [Error('HTTP request to https://journal.example/citation?token=secret rejected with status 500'),
                fixed, 'HTTP request to https://journal.example/citation rejected with status 500'],
            ['plain rejection', fixed, 'plain rejection']]) {
        const c = loopContext({passes: 2});
        c.jobs.push({id: 'job-1', request: {action: 'save', tab_id: 1}});
        c.execute = async () => { throw thrown; };
        await c.run();
        assert.equal(c.reported.length, 1);
        assert.deepEqual(c.reported[0].result, cause === undefined ? {ok: false, error: expected} : {ok: false, cause, error: expected});
        assert.ok(!JSON.stringify(c.reported).includes('secret'));
        // Only a replaced message is worth the Connector's error log.
        assert.deepEqual(c.logged, cause === undefined ? [] : [thrown]);
    }
});

test('an unknown outcome names its cause without query strings or long text', async () => {
    const fixed = /^Connector could not complete the request; inspect this tab and Zotero before retrying$/;
    const refused = new TypeError('HTTP request to https://journal.example/citation?token=secret&id=1 rejected\n  with status 500');
    refused.responseText = '<html>body-secret</html>';
    for (const [thrown, cause] of [
            [refused, 'TypeError: HTTP request to https://journal.example/citation rejected with status 500'],
            [Error('See https://user:secret@journal.example/a/b#secret and http://cdn.example/x?sig=secret.'), 'See https://journal.example/a/b and http://cdn.example/x'],
            [Error('x'.repeat(1000)), 'x'.repeat(300)], ['plain rejection', 'plain rejection'], [undefined, 'undefined']]) {
        const c = backgroundContext();
        c.Zotero.Connector_Browser.onZoteroButtonElementClick = async () => { throw thrown; };
        const result = await c.Zotero.BrowserBridge.execute(backgroundSave);
        assert.equal(result.state, 'outcome_unknown'); assert.match(result.error, fixed);
        assert.equal(result.cause, cause);
        assert.equal(result.tab.id, 9); assert.equal(c.removed, undefined);
        assert.ok(!JSON.stringify(result).includes('secret'));
        assert.deepEqual(c.logged, [thrown]);
    }
    // A save whose message never reached the page returns no receipt.
    const c = backgroundContext(); c.receipt = undefined;
    const lost = await c.Zotero.BrowserBridge.execute(backgroundSave);
    assert.equal(lost.state, 'outcome_unknown'); assert.match(lost.error, fixed);
    assert.equal(lost.cause, 'Connector returned no save receipt. The outcome is unknown; inspect Zotero before retrying');
    // The error log itself failing must not replace the result.
    const broken = backgroundContext();
    broken.Zotero.logError = () => { throw Error('log unavailable'); };
    broken.Zotero.Connector_Browser.onZoteroButtonElementClick = async () => { throw Error('translation message failed'); };
    assert.equal((await broken.Zotero.BrowserBridge.execute(backgroundSave)).cause, 'translation message failed');
});
