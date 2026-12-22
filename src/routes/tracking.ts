import { Hono } from 'hono'
import type { Env } from '../types'

export const tracking = new Hono<{ Bindings: Env }>()

// Minified tracking script with pageviews + custom events — stays under 2KB raw.
//
// Everything after the data-spa check runs only when the snippet has a data-spa
// attribute (any value but "false"). Without it, the script sends one pageview
// per full page load and touches nothing else on the page: existing customers'
// counts depend on that (test/spa-pageviews.test.ts compares the requests).
//
// With data-spa, one pageview is also sent per change of path:
// - pushState, replaceState and back/forward count; query, hash and
//   trailing-slash changes do not.
// - The path is read 300ms after the change, so a client-side redirect counts
//   once, at its destination. pagehide sends a pending pageview early.
// - replaceState within 1s of a counted view is a redirect of that view, not a
//   new one. The path before the call must be the counted one: Next.js calls
//   replaceState inside its popstate handler, after the path has changed.
// - Referrer and UTM tags repeat those of the page load, so reports credit the
//   visit to its real source instead of to the site itself or to Direct.
// - A back/forward-cache restore counts, and a prerendered page counts when shown.
// - A per-site flag keeps a re-run of the same snippet from counting twice.
export const BEAM_JS = `(function(){var s=document.currentScript,id=s&&s.getAttribute('data-site-id');if(!id||navigator.doNotTrack==='1')return;var h=s.getAttribute('data-api')||'';if(!h&&s.src){try{var o=new URL(s.src);h=o.origin;}catch(e){}}var u=h+'/api/collect',q=new URLSearchParams(location.search),z=Intl.DateTimeFormat().resolvedOptions().timeZone,v={site_id:id,path:location.pathname,referrer:document.referrer,screen_width:screen.width,language:navigator.language,timezone:z,utm_source:q.get('utm_source')||undefined,utm_medium:q.get('utm_medium')||undefined,utm_campaign:q.get('utm_campaign')||undefined},x=function(o){var d=JSON.stringify(o);fetch(u,{method:'POST',body:d,headers:{'Content-Type':'application/json'},keepalive:true,credentials:'omit'}).catch(function(){});},b=window.beam||{};b.track=function(n,p){if(!n)return;var e={type:'event',site_id:id,event_name:String(n).slice(0,64),path:location.pathname,referrer:document.referrer,screen_width:screen.width,language:navigator.language,timezone:z};if(p&&typeof p==='object'&&!Array.isArray(p))e.properties=p;x(e)};window.beam=b;var a=s.getAttribute('data-spa');if(a===null||a==='false'){x(v);return}var g='_beam_'+id,l,t,T,n=function(){return location.pathname.replace(/(.)[/]$/,'$1')},y=function(){T=Date.now();l=n();v.path=location.pathname;x(v)},f=function(){clearTimeout(t);t=0;if(n()!==l)y()},c=function(){if(n()!==l)t=t||setTimeout(f,300)},i=function(){y();['pushState','replaceState'].forEach(function(k,r){var o=history[k];history[k]=function(){var e=n(),w=o.apply(this,arguments);if(r&&e===l&&Date.now()-T<1000)l=n();c();return w}});addEventListener('popstate',c);addEventListener('pagehide',f);addEventListener('pageshow',function(e){if(e.persisted)y()})};if(window[g])return;window[g]=1;if(document.prerendering)document.addEventListener('prerenderingchange',i,{once:true});else i()})();`

tracking.get('/js/beam.js', (c) => {
  return new Response(BEAM_JS, {
    headers: {
      'Content-Type': 'application/javascript',
      'Cache-Control': 'public, max-age=86400',
    },
  })
})
