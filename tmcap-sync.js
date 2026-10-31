/* ============================================================================
   TMCAP Sync — shared Supabase backend for the TM Capital deal tools (LIVE ONLY).
   ----------------------------------------------------------------------------
   This file is added to the ONLINE versions of the tools at publish time.
   The local working templates do NOT include it and stay clean, login-free,
   offline HTML.

   Drop-in: a single <script src="tmcap-sync.js"></script> before </body> is all
   a live page needs. This module self-loads supabase-js, auto-detects which of
   the tools it is running in, wires the matching adapter, and adds the
   login gate + deal picker. One engagement = one deal, shared across all tools;
   data is namespaced: data.financials (shared core) + data.capitalDebt /
   data.valuation / data.buyerMap / data.modeling (each tool's slice). Saves
   merge-preserve the other tools' slices. The Deal Hub can pre-select which
   engagement a tool opens by writing localStorage 'tmcap_open' before navigating.
============================================================================ */
(function(){
  var SB_URL='https://gqfenyizbrpxcuwutdkc.supabase.co';
  var SB_KEY='sb_publishable_lSoh_2_nmdSRBSzeJRI88Q__L0I0rcc';

  var sb=null, A=null, LIST=[], authed=false, t=null;
  var CUR={ id:null, data:{}, loading:false };

  function $id(id){ return document.getElementById(id); }
  function status(s){ var e=$id('tmcap-status'); if(e) e.textContent=s; }
  function esc(s){ return String(s==null?'':s).replace(/[&<>"]/g,function(c){return ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]; }); }

  /* ---------------- injected UI (login overlay + floating deal picker) ------- */
  function injectUI(){
    if($id('tmcap-style')) return;
    var css=''
      +'.tmcap-pick{display:inline-flex;align-items:center;gap:7px;font-family:Inter,system-ui,sans-serif;}'
      +'.tmcap-pick .lbl{font-size:8.5px;letter-spacing:.18em;text-transform:uppercase;color:#b08d57;font-weight:700;}'
      +'.tmcap-pick select{background:#141821;color:#f4f1ea;border:1px solid #2b313b;border-radius:4px;padding:4px 8px;font:inherit;font-size:12px;max-width:230px;cursor:pointer;}'
      +'.tmcap-pick #tmcap-status{font-size:8.5px;letter-spacing:.07em;text-transform:uppercase;color:#8a847d;font-weight:700;min-width:50px;}'
      +'.tmcap-pick .tmcap-out{background:none;border:none;color:#8a847d;cursor:pointer;font-size:11px;padding:0 2px;}'
      +'.tmcap-pick .tmcap-out:hover{color:#b08d57;}'
      +'.tmcap-pick .tmcap-enable{background:none;border:0;color:#8a847d;cursor:pointer;font:inherit;font-size:9.5px;letter-spacing:.05em;text-transform:lowercase;padding:0 2px;opacity:.7;transition:opacity .12s,color .12s;}'
      +'.tmcap-pick .tmcap-enable:hover{opacity:1;color:#b08d57;}'
      +'#tmcap-bar-float{position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:9000;background:rgba(11,14,19,.93);backdrop-filter:blur(6px);border:1px solid rgba(176,141,87,.3);border-radius:7px;padding:6px 11px;box-shadow:0 6px 24px rgba(11,14,19,.25);}'
      +'#tmcap-login{position:fixed;inset:0;z-index:9500;background:#0b0e13;color:#f4f1ea;display:flex;align-items:center;justify-content:center;font-family:Inter,system-ui,sans-serif;}'
      +'#tmcap-login .box{max-width:330px;width:100%;padding:24px;text-align:center;}'
      +'#tmcap-login .wm{font-family:"Playfair Display",Georgia,serif;font-size:30px;font-weight:500;letter-spacing:-.01em;}'
      +'#tmcap-login .wm .d{color:#b08d57;}'
      +'#tmcap-login .sub{font-size:10px;letter-spacing:.22em;text-transform:uppercase;color:#b08d57;font-weight:600;margin:6px 0 28px;}'
      +'#tmcap-login input{width:100%;box-sizing:border-box;padding:11px 13px;margin-bottom:10px;border:1px solid #2b313b;border-radius:4px;background:#141821;color:#fff;font:inherit;font-size:14px;}'
      +'#tmcap-login button{width:100%;padding:11px;background:#b08d57;color:#0b0e13;border:none;border-radius:4px;font-weight:700;font-size:13px;letter-spacing:.05em;cursor:pointer;font-family:inherit;}'
      +'#tmcap-login .err{color:#d98c8c;font-size:12px;margin-top:11px;min-height:16px;}';
    var st=document.createElement('style'); st.id='tmcap-style'; st.textContent=css; document.head.appendChild(st);

    var lo=document.createElement('div'); lo.id='tmcap-login';
    lo.innerHTML='<div class="box"><div class="wm">TM&nbsp;Capital<span class="d">.</span></div>'
      +'<div class="sub">'+esc(A.title||'Deal Tools')+'</div>'
      +'<input id="tmcap-email" type="email" placeholder="Team email" autocomplete="username">'
      +'<input id="tmcap-pw" type="password" placeholder="Password" autocomplete="current-password">'
      +'<button id="tmcap-signin">Sign in</button><div class="err" id="tmcap-err"></div>'
      +'<div style="color:#6a6560;font-size:11px;margin-top:16px;">Shared team access · confidential</div></div>';
    document.body.appendChild(lo);

    var pick=document.createElement('div'); pick.className='tmcap-pick';
    pick.innerHTML='<span class="lbl" id="tmcap-lbl">Deal</span>'
      +'<select id="tmcap-picker" style="display:none"></select>'
      +'<span id="tmcap-status"></span>'
      +'<button class="tmcap-enable" id="tmcap-enable" title="Sign in once to sync deals across devices">↻ enable sync</button>'
      +'<button class="tmcap-out" id="tmcap-signout" title="Sign out" style="display:none">⏻</button>';
    var mount=$id('tmcap-mount');
    if(mount){ mount.appendChild(pick); }
    else { var fb=document.createElement('div'); fb.id='tmcap-bar-float'; fb.appendChild(pick); document.body.appendChild(fb); }

    $id('tmcap-signin').onclick=signIn;
    ['tmcap-email','tmcap-pw'].forEach(function(id){ $id(id).onkeydown=function(e){ if(e.key==='Enter') signIn(); }; });
    $id('tmcap-picker').onchange=function(e){ var v=e.target.value; if(v==='__new') doNew(); else if(v) doOpen(v); };
    $id('tmcap-signout').onclick=function(){ if(sb) sb.auth.signOut().then(function(){ location.reload(); }); };
    $id('tmcap-enable').onclick=function(){ showLogin(); };
  }
  // Swap the picker bar between local-only mode (just the enable-sync link)
  // and synced mode (deal picker dropdown + sign-out button).
  function setSyncedUI(synced){
    var lbl=$id('tmcap-lbl'), picker=$id('tmcap-picker'), enable=$id('tmcap-enable'), out=$id('tmcap-signout');
    if(picker) picker.style.display = synced ? '' : 'none';
    if(out)    out.style.display    = synced ? '' : 'none';
    if(enable) enable.style.display  = synced ? 'none' : '';
    if(lbl)    lbl.textContent      = synced ? 'Deal' : 'Local';
  }
  function showLogin(){ var o=$id('tmcap-login'); if(o)o.style.display='flex'; status('signed out'); }
  function hideLogin(){ var o=$id('tmcap-login'); if(o)o.style.display='none'; }
  function signIn(){
    var email=($id('tmcap-email').value||'').trim(), pw=$id('tmcap-pw').value, err=$id('tmcap-err'), b=$id('tmcap-signin');
    err.textContent=''; b.disabled=true; b.textContent='Signing in…';
    sb.auth.signInWithPassword({email:email,password:pw}).then(function(r){
      b.disabled=false; b.textContent='Sign in';
      if(r.error){ err.textContent=r.error.message; return; }
      hideLogin(); onAuthed();
    });
  }
  function onAuthed(){ authed=true; status('connected'); setSyncedUI(true); loadList(); }

  function loadList(){
    sb.from('engagements').select('id,name,mode,updated_at').order('updated_at',{ascending:false}).then(function(r){
      if(r.error){ status('error'); return; }
      LIST=r.data||[]; renderPicker();
      // The Deal Hub can request a specific engagement via localStorage 'tmcap_open'.
      var pref=null; try{ pref=localStorage.getItem('tmcap_open'); }catch(e){}
      if(pref){ try{ localStorage.removeItem('tmcap_open'); }catch(e){} }
      if(pref==='__new'){ doNew(); }
      else if(pref && LIST.find(function(e){return e.id===pref;})){ doOpen(pref); }
      else if(!CUR.id && LIST.length){ doOpen(LIST[0].id); }
      else { status('connected'); }
    });
  }
  function renderPicker(){
    var sel=$id('tmcap-picker'); if(!sel) return;
    sel.innerHTML='<option value="__new">＋ New deal</option>'+LIST.map(function(e){
      return '<option value="'+e.id+'"'+(e.id===CUR.id?' selected':'')+'>'+esc(e.name||'Untitled')+'</option>';
    }).join('');
  }
  function doOpen(id){
    sb.from('engagements').select('data,name,mode').eq('id',id).single().then(function(r){
      if(r.error||!r.data) return;
      var d=r.data.data||{}; CUR.id=id; CUR.data=d; CUR.loading=true;
      try {
        if(A.setState)      A.setState(d[A.tool]||null, {name:r.data.name, mode:r.data.mode, modeling:d.modeling});
        if(A.setFinancials) A.setFinancials(d.financials||{});   // shared core authoritative, applied last
      } finally { setTimeout(function(){ CUR.loading=false; }, 0); }
      renderPicker(); status('connected');
    });
  }
  function doNew(){
    CUR.id=null; CUR.data={}; CUR.loading=true;
    try { if(A.onNew) A.onNew(); } finally { setTimeout(function(){ CUR.loading=false; }, 0); }
    renderPicker(); status('new deal');
  }
  function save(){
    if(!authed||!sb||!A||CUR.loading) return;
    clearTimeout(t);
    t=setTimeout(function(){
      status('saving…');
      var data=Object.assign({}, CUR.data||{});
      data[A.tool]=A.getState();
      if(A.getFinancials){ var f=A.getFinancials(); if(f) data.financials=f; }
      var row={ name:(A.getName&&A.getName())||'Untitled', mode:(A.getMode&&A.getMode())||'capital', anchor:'', data:data };
      if(CUR.id) row.id=CUR.id;
      sb.from('engagements').upsert(row).select('id').single().then(function(r){
        if(r.error){ status('save error'); return; }
        CUR.id=r.data.id; CUR.data=data;
        var ex=LIST.find(function(e){return e.id===CUR.id;});
        if(ex){ ex.name=row.name; ex.mode=row.mode; } else { LIST.unshift({id:CUR.id,name:row.name,mode:row.mode}); }
        renderPicker(); status('saved ✓');
      });
    }, 700);
  }

  window.TMCAP={
    init:function(adapter){
      A=adapter; injectUI();
      ensureSupabase(function(){
        if(!window.supabase){ status('offline'); hideLogin(); return; }
        sb=window.supabase.createClient(SB_URL,SB_KEY,{auth:{persistSession:true,autoRefreshToken:true}});
        sb.auth.getSession().then(function(r){ hideLogin(); if(r.data&&r.data.session){ onAuthed(); } else { setSyncedUI(false); status("local only"); } });
      });
    },
    save:save,
    currentId:function(){ return CUR.id; }
  };

  /* ---------------- supabase-js self-loader -------------------------------- */
  function ensureSupabase(cb){
    if(window.supabase) return cb();
    var s=document.createElement('script');
    s.src='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
    s.onload=cb; s.onerror=function(){ cb(); };
    document.head.appendChild(s);
  }

  /* ---------------- auto-detect the tool + build its adapter --------------- */
  function wrap(name){
    var fn=window[name];
    if(typeof fn==='function' && !fn.__tmcap){
      var orig=fn;
      window[name]=function(){ var r=orig.apply(this,arguments); save(); return r; };
      window[name].__tmcap=true;
    }
  }
  function detect(){
    // Modeling & Funding Studio: exposes a ready-made adapter (drives its own saves via window.TMCAP.save()).
    if(window.MODELING_ADAPTER) return window.MODELING_ADAPTER;
    // Equity Story Builder: the presenter; consumes the model's narrative pack on open.
    if(window.STORY_ADAPTER) return window.STORY_ADAPTER;
    // Valuation & Synergy Model: lowercase `state` + the financials helpers
    try{ if(typeof exportClientFinancials==='function' && typeof importClientFinancials==='function' && typeof state==='object' && state){
      wrap('renderAll');
      return {
        tool:'valuation', title:'Valuation & Synergy Model',
        getName:function(){ try{ return (state&&state.clientName)||(window.CLIENT_CONFIG&&CLIENT_CONFIG.clientName)||'Untitled'; }catch(e){ return 'Untitled'; } },
        getState:function(){ try{ return JSON.parse(JSON.stringify(state)); }catch(e){ return {}; } },
        setState:function(s,meta){ try{ if(s&&typeof s==='object'){ for(var k in s){ if(Object.prototype.hasOwnProperty.call(s,k)) state[k]=s[k]; } } if(meta&&meta.name){ state.clientName=meta.name; if(window.CLIENT_CONFIG) CLIENT_CONFIG.clientName=meta.name; } if(typeof renderAll==='function') renderAll(); }catch(e){} },
        getFinancials:function(){ try{ return exportClientFinancials(); }catch(e){ return null; } },
        setFinancials:function(f){ try{ if(f&&Object.keys(f).length) importClientFinancials(f); }catch(e){} },
        onNew:function(){ try{ state.clientName='Untitled'; if(window.CLIENT_CONFIG) CLIENT_CONFIG.clientName='Untitled'; state.hasRealFinancials=false; if(typeof renderAll==='function') renderAll(); }catch(e){} }
      };
    } }catch(e){}
    // Buyer Universe Map: persistLocal + rerenderAll + STATE.client
    try{ if(typeof persistLocal==='function' && typeof rerenderAll==='function' && typeof STATE==='object' && STATE && STATE.client!==undefined){
      wrap('persistLocal');
      return {
        tool:'buyerMap', title:'Buyer Universe Map',
        getName:function(){ try{ return (STATE&&STATE.client)||'Untitled'; }catch(e){ return 'Untitled'; } },
        getState:function(){ try{ return JSON.parse(JSON.stringify(STATE)); }catch(e){ return {}; } },
        setState:function(s,meta){ try{ if(s&&typeof s==='object'&&Array.isArray(s.archetypes)){ STATE=s; } else if(STATE&&Array.isArray(STATE.archetypes)){ STATE.archetypes.forEach(function(a){ a.buyers=[]; }); } if(meta&&meta.name&&STATE){ STATE.client=meta.name; } if(typeof rerenderAll==='function') rerenderAll(); }catch(e){} },
        onNew:function(){ try{ if(STATE){ STATE.client=''; (STATE.archetypes||[]).forEach(function(a){ a.buyers=[]; }); } if(typeof rerenderAll==='function') rerenderAll(); }catch(e){} }
      };
    } }catch(e){}
    // Capital & Debt Map: MODES + defaultFinancials + STATE.mode
    try{ if(typeof MODES==='object' && MODES && typeof defaultFinancials==='function' && typeof STATE==='object' && STATE && STATE.mode){
      wrap('saveLocal');
      return {
        tool:'capitalDebt', title:'Capital & Debt Map',
        getName:function(){ try{ return STATE.engagement||'Untitled'; }catch(e){ return 'Untitled'; } },
        getMode:function(){ try{ return STATE.mode; }catch(e){ return 'capital'; } },
        getState:function(){ try{ return STATE; }catch(e){ return {}; } },
        setState:function(s,meta){ try{
          var d=(s && MODES[s.mode] && Array.isArray(s.archetypes)) ? s : freshState((s&&MODES[s.mode])?s.mode:'capital');
          if(meta&&meta.name && !d.engagement) d.engagement=meta.name;
          if(!d.financials) d.financials=defaultFinancials();
          STATE=d;
          var ie=document.getElementById('in-engagement'); if(ie) ie.value=STATE.engagement||'';
          var ia=document.getElementById('in-anchor'); if(ia) ia.value=STATE.anchor||'';
          if(typeof render==='function') render();
        }catch(e){} },
        getFinancials:function(){ try{ return STATE.financials; }catch(e){ return null; } },
        setFinancials:function(f){ try{ if(f&&Object.keys(f).length){ STATE.financials=Object.assign(defaultFinancials(), f); } if(typeof render==='function') render(); }catch(e){} },
        onNew:function(){ try{ STATE=freshState(STATE.mode); var ie=document.getElementById('in-engagement'); if(ie) ie.value=''; var ia=document.getElementById('in-anchor'); if(ia) ia.value=''; if(typeof render==='function') render(); }catch(e){} }
      };
    } }catch(e){}
    return null;
  }
  function tryAutoInit(n){
    var ad=detect();
    if(ad){ window.TMCAP.init(ad); return; }
    if(n<25) setTimeout(function(){ tryAutoInit(n+1); }, 150);
  }
  function boot(){ tryAutoInit(0); }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
