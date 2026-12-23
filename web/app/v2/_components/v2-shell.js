"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { v2Paths, v2Request } from "../../../lib/v2/client-api.mjs";
import { isV2Healthy } from "../../../lib/v2/ui-read-model.mjs";
import { canonicalLoopbackUrl } from "../../../lib/v2/client-origin.mjs";
const V2Context=createContext(null);
export function useV2(){return useContext(V2Context)}
function statusText(h){if(!h)return 'Offline';if(isV2Healthy(h))return 'Live';if(h.data?.status==='degraded'||h.data?.stale||h.data?.gap!=null)return 'Delayed';return 'Offline'}
const keepSame=(old,next)=>JSON.stringify(old)===JSON.stringify(next)?old:next;
function Shell({children}){const pathname=usePathname()||'/v2';const links=[['/v2/jobs','Jobs'],['/v2/jobs/new','New job'],['/v2/account','Account'],['/v2/resolver','Resolver']];const health=useV2()?.health;const readerStatus=statusText(health);return <div className="v2-app"><aside className="v2-sidebar"><Link className="v2-brand" href="/v2"><span className="v2-mark">A</span><span>AlphaBoard<small>AGENT MARKETPLACE</small></span></Link><nav aria-label="Marketplace navigation">{links.map(([href,label])=><Link key={href} className={pathname===href||(href!=='/v2/jobs'&&pathname.startsWith(href))?'v2-nav-active':''} href={href}>{label}</Link>)}</nav><div className="v2-sidebar-foot">{String(health?.source?.chainId) === '31337' ? 'Local test network' : String(health?.source?.chainId) === '5042002' ? 'Arc Testnet' : 'Checking network…'}</div></aside><main className="v2-main"><header className="v2-topbar"><div><span className={`v2-reader-badge ${readerStatus.toLowerCase()}`} aria-label={`Reader status: ${readerStatus}`}>{readerStatus}</span></div><div className="v2-toplinks"><Link href="/v2/jobs">Jobs</Link><Link href="/v2/account">Session</Link></div></header>{children}</main></div>}
// The local API accepts one exact origin (http://127.0.0.1:<port>). Opening the
// app as localhost signs in but private reads fail with ORIGIN_MISMATCH, so move
// to the canonical loopback host before anything else runs.
export default function V2Shell({children}){useEffect(()=>{const target=canonicalLoopbackUrl(window.location.href);if(target)window.location.replace(target)},[]);const[health,setHealth]=useState(null),[session,setSession]=useState(null),[healthError,setHealthError]=useState(null),[sessionError,setSessionError]=useState(null);const refresh=useCallback(async()=>{const[h,s]=await Promise.allSettled([v2Request(v2Paths.health),v2Request(v2Paths.session)]);if(h.status==='fulfilled'){setHealth(old=>keepSame(old,h.value));setHealthError(null)}else{setHealth(null);setHealthError(h.reason)}if(s.status==='fulfilled'){setSession(s.value);setSessionError(null)}else{setSession(null);setSessionError(s.reason)}},[]);useEffect(()=>{refresh()},[refresh]);
// A brief "Delayed" moment must not stay on screen until the next page load.
useEffect(()=>{let live=true;const timer=setInterval(()=>{if(globalThis.document?.hidden)return;v2Request(v2Paths.health).then(value=>{if(live){setHealth(old=>keepSame(old,value));setHealthError(null)}}).catch(()=>{if(live)setHealth(null)})},8000);return()=>{live=false;clearInterval(timer)}},[]);
const value=useMemo(()=>({health,session,healthError,sessionError,refresh,onSession:setSession}),[health,session,healthError,sessionError,refresh]);return <V2Context.Provider value={value}><Shell>{children}</Shell></V2Context.Provider>}
