import type {Rule} from '../auto-debate/types.ts'
import {START_MANUAL} from './command.ts'

function matches(pattern:string,value:string) {
  return new RegExp('^'+pattern.replace(/[.+^${}()|[\]\\]/g,'\\$&').replaceAll('*','.*').replaceAll('?','.')+'$','s').test(value)
}

function configuredAction(permission:unknown, tool:string, participant:string) {
  let result:Rule['action']|undefined
  let configured=false
  for(const [key,value] of Object.entries(typeof permission==='string'?{'*':permission}:permission ?? {})) {
    if(!matches(key,tool))continue
    configured=true
    for(const [pattern,action] of Object.entries(typeof value==='string'?{'*':value}:value ?? {})) {
      if(matches(pattern,participant) && (action==='allow'||action==='deny'||action==='ask'))result=action
    }
  }
  return result ?? (configured?'ask':undefined)
}

/** Mirror restrictions before the integration adds its direct task denials. */
export function startRules(names:readonly string[],...layers:unknown[]) {
  return Object.fromEntries([['*','deny'],...names.map(name=>{
    const actions=layers.flatMap(p=>['task',START_MANUAL].map(tool=>configuredAction(p,tool,name)))
    return [name,actions.includes('deny')?'deny':actions.includes('ask')?'ask':'allow']
  })])
}

export function nativeAction(rules:readonly Rule[],tool:string,name:string) {
  return rules.findLast(r=>matches(r.permission,tool)&&matches(r.pattern,name))?.action
}
