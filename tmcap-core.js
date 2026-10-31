/* ============================================================
   tmcap-core.js  .  TM Capital shared spine
   Offline, no network, no DOM chrome. Pure functions with no dependency on any
   app's globals. Extracted from the Equity Story Builder so that it and the
   Modeling Studio share ONE provenance/data engine, ONE audience-lens + export
   model, and ONE design-token set. Exposes a single global: TMCAPCORE.

   Two orthogonal axes live here:
     - AUDIENCE (presentation): buyer < client < internal. Filters what a reader sees.
     - SOURCE_TYPE (provenance): user_input | uploaded_file | calculated |
       assumption | ai_hypothesis | external_market_source. Drives trust/QA.
   A source record is {id, label, value, url, asOf, source_type?}. The Story
   Builder writes value as a hand-typed string; the Modeling Studio writes it
   programmatically and tags source_type. Same registry, two writers.
   ============================================================ */
(function (global) {
  'use strict';

  /* ---- utilities ---- */
  function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');}
  function inlineMd(s){return String(s).replace(/\*\*(.+?)\*\*/g,'<b>$1</b>');}
  function paras(t){return String(t||'').split(/\n{2,}/).map(function(p){return p.trim();}).filter(Boolean)
    .map(function(p){return '<p>'+inlineMd(esc(p)).replace(/\n/g,'<br>')+'</p>';}).join('');}
  function splitCsv(s){s=String(s==null?'':s);return (s.indexOf('\t')>=0?s.split('\t'):s.split(',')).map(function(x){return x.trim();});}
  function fmtNum(v){if(v===''||v==null)return'';var n=typeof v==='number'?v:parseFloat(v);if(isNaN(n))return esc(v);return n.toLocaleString('en-US',{maximumFractionDigits:1});}
  function isNumlike(s){return /^[-+]?[$£€]?\s?[\d,]*\.?\d+\s?[%x]?$/.test(String(s).trim());}
  function slug(s){return String(s||'story').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,48)||'story';}
  function hexToRgb(h){h=h.replace('#','');if(h.length===3)h=h.split('').map(function(c){return c+c;}).join('');var n=parseInt(h,16);return[n>>16&255,n>>8&255,n&255];}
  function rgbToHex(r,g,b){return '#'+[r,g,b].map(function(x){return Math.max(0,Math.min(255,Math.round(x))).toString(16).padStart(2,'0');}).join('');}
  function mix(a,b,t){var A=hexToRgb(a),B=hexToRgb(b);return rgbToHex(A[0]+(B[0]-A[0])*t,A[1]+(B[1]-A[1])*t,A[2]+(B[2]-A[2])*t);}
  function shade(hex,pct){var c=hexToRgb(hex),f=1+pct/100;return rgbToHex(c[0]*f,c[1]*f,c[2]*f);}
  var ROMAN=['','I','II','III','IV','V','VI','VII','VIII','IX','X','XI','XII','XIII','XIV'];
  function roman(n){return ROMAN[n]||(''+n);}

  /* ---- audience tiers (presentation axis): buyer < client < internal ---- */
  var TIERS={buyer:1,client:2,internal:3};
  var LENSES=[{key:'buyer',label:'Buyer'},{key:'client',label:'Client'},{key:'internal',label:'Internal'}];
  function tierOf(x){return TIERS[(x&&x.audience)||'buyer']||1;}
  function visibleAt(x,aud){return tierOf(x)<=TIERS[aud||'internal'];}
  function audienceMark(aud){
    if(aud==='buyer'||!aud)return '';
    var txt=aud==='internal'?'STS internal · working draft · not for distribution':'Confidential · client version · not for onward distribution';
    return '<div class="audmark aud-'+aud+'">'+esc(txt)+'</div>';
  }

  /* ---- provenance / data registry (parameterized by a sources[] array).
     {{id}} substitutes value (pre-render, works in numeric fields too).
     [[id]] substitutes value + a numbered, back-linked footnote; cited-only
     sources collect into renderSourcesAppendix(). ---- */
  var SOURCE_TYPES=['user_input','uploaded_file','calculated','assumption','ai_hypothesis','external_market_source'];
  function makeCites(){return {order:[],map:{}};}
  function dataEntry(sources,id){return (sources||[]).filter(function(s){return s.id===id;})[0];}
  function resolveTokens(v,sources){
    if(typeof v==='string')return v.replace(/\{\{([a-zA-Z0-9_\-]+)\}\}/g,function(m,id){var s=dataEntry(sources,id);return (s&&s.value!=null&&s.value!=='')?String(s.value):m;});
    if(Array.isArray(v))return v.map(function(x){return resolveTokens(x,sources);});
    if(v&&typeof v==='object'){var o={};for(var k in v){o[k]=resolveTokens(v[k],sources);}return o;}
    return v;
  }
  function citeNum(cites,id){if(cites.map[id])return cites.map[id];var n=cites.order.length+1;cites.map[id]=n;cites.order.push(id);return n;}
  function applyCitations(html,sources,cites){
    return String(html).replace(/\[\[([a-zA-Z0-9_\-]+)\]\]/g,function(m,id){
      var src=dataEntry(sources,id);
      if(!src)return '<sup class="cite cite-x" title="Unknown source id: '+esc(id)+'">[?]</sup>';
      var n=citeNum(cites,id);
      return (src.value?esc(src.value):'')+'<sup class="cite"><a href="#src'+n+'">'+n+'</a></sup>';
    });
  }
  function renderSourcesAppendix(sources,cites){
    if(!cites.order.length)return '';
    var items=cites.order.map(function(id,i){
      var s=dataEntry(sources,id)||{};
      var n=i+1;
      var val=s.value?' <b>'+esc(s.value)+'</b>':'';
      var link=s.url?' <a href="'+esc(s.url)+'" target="_blank" rel="noopener">'+esc(s.url)+'</a>':'';
      var asof=s.asOf?' · as of '+esc(s.asOf):'';
      return '<li id="src'+n+'"><span class="src-n">'+n+'</span><span>'+esc(s.label||id)+val+link+asof+'</span></li>';
    }).join('');
    return '<section id="sources"><div class="wrap"><div class="eyebrow"><span class="rn">§</span>Appendix</div><h2 class="sec">Sources</h2><ol class="srclist">'+items+'</ol></div></section>';
  }

  /* ---- brand design tokens (the shared gold/ink/paper identity) ---- */
  var THEMES = {
    sts:  { name:'STS Capital (green)', accent:'#2E7D5B', accent2:'#1F5C42',
      vars:"--ink:#120F11;--ink2:#2E2A2A;--slate:#6E6864;--mute:#8A847F;--line:#E2DED7;--line2:#EFEBE4;--paper:#FAF8F4;--card:#ffffff;--cover:#0B1712;--accent:#2E7D5B;--accent2:#1F5C42;--cream:#E9F2EC;--gold:#b08d57;--gold2:#8a6c39;--goldcream:#FCEFD9;--blue:#3E6E8E;--red:#A23B2B;--purple:#6A5390;--sh:0 1px 3px rgba(0,0,0,.06),0 4px 16px rgba(0,0,0,.05);--sh2:0 2px 6px rgba(0,0,0,.07),0 12px 32px rgba(0,0,0,.08);" },
    gold: { name:'TM Capital (gold)', accent:'#b08d57', accent2:'#8a6c39',
      vars:"--ink:#120F11;--ink2:#2E2A2A;--slate:#6E6864;--mute:#888888;--line:#E5DFD4;--line2:#F0ECE4;--paper:#FAF8F4;--card:#ffffff;--cover:#120F11;--accent:#b08d57;--accent2:#8a6c39;--cream:#FCEFD9;--gold:#b08d57;--gold2:#8a6c39;--goldcream:#FCEFD9;--blue:#4A5A6E;--red:#A23B2B;--purple:#6A5390;--sh:0 1px 3px rgba(0,0,0,.06),0 4px 16px rgba(0,0,0,.05);--sh2:0 2px 6px rgba(0,0,0,.07),0 12px 32px rgba(0,0,0,.08);" },
    ink:  { name:'Ink (neutral navy)', accent:'#3E6E8E', accent2:'#2C5067',
      vars:"--ink:#11161B;--ink2:#293039;--slate:#5E6873;--mute:#8A929B;--line:#E1E4E8;--line2:#EEF1F4;--paper:#F8F9FB;--card:#ffffff;--cover:#0E1620;--accent:#3E6E8E;--accent2:#2C5067;--cream:#E7EFF4;--gold:#b08d57;--gold2:#8a6c39;--goldcream:#FCEFD9;--blue:#3E6E8E;--red:#A23B2B;--purple:#6A5390;--sh:0 1px 3px rgba(0,0,0,.06),0 4px 16px rgba(0,0,0,.05);--sh2:0 2px 6px rgba(0,0,0,.07),0 12px 32px rgba(0,0,0,.08);" }
  };
  var FONTS = {
    editorial:{ name:'Editorial', serif:"'Source Serif 4',Georgia,'Times New Roman',serif", sans:"'Source Sans 3',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      link:'https://fonts.googleapis.com/css2?family=Source+Sans+3:ital,wght@0,400;0,600;0,700;1,400&family=Source+Serif+4:opsz,wght@8..60,400;8..60,500;8..60,600;8..60,700&display=swap' },
    tmcapital:{ name:'TM Capital', serif:"'Playfair Display',Georgia,serif", sans:"'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif",
      link:'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Playfair+Display:wght@500;600;700&display=swap' }
  };

  global.TMCAPCORE = {
    esc: esc, inlineMd: inlineMd, paras: paras, splitCsv: splitCsv, fmtNum: fmtNum, isNumlike: isNumlike, slug: slug,
    hexToRgb: hexToRgb, rgbToHex: rgbToHex, mix: mix, shade: shade, ROMAN: ROMAN, roman: roman,
    TIERS: TIERS, LENSES: LENSES, tierOf: tierOf, visibleAt: visibleAt, audienceMark: audienceMark,
    makeCites: makeCites, dataEntry: dataEntry, resolveTokens: resolveTokens, applyCitations: applyCitations, renderSourcesAppendix: renderSourcesAppendix,
    THEMES: THEMES, FONTS: FONTS, SOURCE_TYPES: SOURCE_TYPES,
    BRAND: { gold:'#b08d57', gold2:'#8a6c39', goldText:'#876a37', ink:'#0b0e13', paper:'#f2ede3' }  // one canonical TM Capital gold for every tool
  };
})(typeof window !== 'undefined' ? window : this);
