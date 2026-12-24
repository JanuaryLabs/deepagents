# The scripts of the measurement

The scripts behind [measurement.md](./measurement.md), as they were run on 2026-12-24. One line differs in each: `R`, the root of the checkout, was an absolute path and is now the current folder, so run them from the root of the repo. They were not run again after that change.

## codemod.mjs

The first version: it applies the pass 1 transforms to the listed files. It was run for measurement only: it lints in memory and writes the changed copies to an output folder, never to the repo.

<!-- prettier-ignore -->
```js
// usage: node codemod.mjs <list.json of repo-relative files> <outDir>   Reads the repo, writes only outDir.
import fs from 'node:fs';import path from 'node:path';import {createRequire} from 'node:module';
const R=process.cwd()+'/';const req=createRequire(R+'package.json');
const {ESLint}=req('eslint');const ts=req('typescript');const tse=req('@typescript-eslint/eslint-plugin').rules;const regexp=req('eslint-plugin-regexp').rules;
const [,,list,out]=process.argv;const stats={applied:{},skipped:{}};const cur={file:''};
const base=rule=>rule.meta?rule:rule.default;
/** The rule itself, but a report carries as its fix what `pick` gives, and a report without one is dropped. */
const wrap=(rule,pick)=>{rule=base(rule);return{meta:{...rule.meta,fixable:'code',hasSuggestions:false,defaultOptions:rule.meta.defaultOptions},create(context){
  const proxy=Object.create(context,{report:{value:d=>{const fix=pick(d,context);if(!fix)return;context.report({node:d.node,loc:d.loc,message:'x',fix})}}});return rule.create(proxy)}}};
const sug=id=>d=>d.suggest?.find(s=>s.messageId===id)?.fix;
const pure=n=>n.type==='Identifier'||n.type==='ThisExpression'||(n.type==='ChainExpression'&&pure(n.expression))||(n.type==='MemberExpression'&&pure(n.object)&&(!n.computed||n.property.type==='Literal'));
/** True where only the truthiness of the value is read: a condition, a statement, an object spread, a JSX child, assert.ok. */
function truthOnly(n){const p=n.parent;switch(p.type){
  case 'IfStatement':case 'WhileStatement':case 'DoWhileStatement':case 'ForStatement':case 'ConditionalExpression':return p.test===n;
  case 'UnaryExpression':return p.operator==='!';case 'ExpressionStatement':return true;
  case 'SpreadElement':return p.parent.type==='ObjectExpression'&&n.type==='LogicalExpression'&&n.operator==='&&';
  case 'JSXExpressionContainer':return p.parent.type!=='JSXAttribute'&&n.type==='LogicalExpression'&&n.operator==='&&';
  case 'CallExpression':return p.arguments[0]===n&&/^(assert|assert\.ok|ok)$/.test(p.callee.type==='Identifier'?p.callee.name:p.callee.type==='MemberExpression'?`${p.callee.object.name}.${p.callee.property.name}`:'');
  case 'LogicalExpression':return p.operator!=='??'&&truthOnly(p);default:return false}}
const bool=wrap(tse['strict-boolean-expressions'],(d,c)=>{const id=d.messageId;const n=d.node;const str=id==='conditionErrorNullableString',num=id==='conditionErrorNullableNumber';if(!str&&!num)return;
  const sc=c.sourceCode,sv=sc.parserServices;const skip=k=>{const x=id+': '+k;(stats.skipped[x]??=new Set()).add(cur.file+n.range[0]);};
  if(!pure(n))return skip('impure expression');if(!truthOnly(n))return skip('value position');
  const inner=n.type==='ChainExpression'?n.expression:n;
  if(num&&!(inner.type==='MemberExpression'&&['length','size'].includes(inner.property.name)))return skip('number that may be NaN');
  const t=sv.program.getTypeChecker().getTypeAtLocation(sv.esTreeNodeToTSNodeMap.get(n));const fl=(t.isUnion()?t.types:[t]).reduce((a,x)=>a|x.flags,0);
  const vals=[];if(fl&ts.TypeFlags.Undefined)vals.push('undefined');if(fl&ts.TypeFlags.Null)vals.push('null');vals.push(str?"''":'0');
  const neg=n.parent.type==='UnaryExpression',tgt=neg?n.parent:n,j=neg?'||':'&&',pp=tgt.parent,x=sc.getText(n);
  const body=vals.map(v=>`${x} ${neg?'===':'!=='} ${v}`).join(` ${j} `);
  const wrapIt=(pp.type==='LogicalExpression'&&pp.operator!==j)||pp.type==='UnaryExpression';
  return f=>f.replaceText(tgt,wrapIt?`(${body})`:body)});
const own=create=>({meta:{type:'problem',fixable:'code',schema:[]},create});
const resolvers=own(c=>{const go=(holder,id,init)=>{if(init?.type!=='CallExpression'||c.sourceCode.getText(init.callee)!=='Promise.withResolvers')return;const a=init.typeArguments;if(!a||a.params.length!==1||a.params[0].type!=='TSVoidKeyword'||holder.typeAnnotation)return;
  c.report({node:init,message:'x',fix:f=>[f.insertTextAfter(id,': PromiseWithResolvers<void>'),f.remove(a)]})};
  return{VariableDeclarator:n=>{if(n.id.type==='Identifier')go(n.id,n.id,n.init)},PropertyDefinition:n=>go(n,n.key,n.value)}});
const voidUsing=own(c=>({'ExpressionStatement > UnaryExpression[operator="void"] > Identifier'(n){const st=n.parent.parent;let s=c.sourceCode.getScope(n),v;while(s&&!(v=s.set.get(n.name)))s=s.upper;const def=v?.defs[0];
  if(!def||def.type!=='Variable'||!/using$/.test(def.parent.kind)){(stats.skipped['void x; not a using declaration']??=new Set()).add(cur.file+n.range[0]);return}
  const t=c.sourceCode.text;let a=st.range[0];while(' \t'.includes(t[a-1]))a--;let b=st.range[1];if(t[a-1]==='\n'&&t[b]==='\n')b++;else a=st.range[0];
  c.report({node:n,message:'x',fix:f=>f.removeRange([a,b])})}}));
const rules={bool,resolvers,'void-using':voidUsing,'void-return':wrap(tse['strict-void-return'],sug('suggestAddVoidOp')),'catch-unknown':wrap(tse['use-unknown-in-catch-callback-variable'],d=>d.suggest?.find(s=>/addUnknownTypeAnnotation|wrongType/i.test(s.messageId))?.fix),capture:wrap(regexp['no-unused-capturing-group'],d=>d.suggest?.find(s=>/nonCaptur/i.test(s.messageId))?.fix)};
if(process.env.CHAIN)rules.chain=wrap(tse['no-unnecessary-condition'],sug('suggestRemoveOptionalChain'));
const plugin={rules};const TS=['**/*.ts','**/*.tsx','**/*.mts','**/*.cts'];
const mk=fix=>new ESLint({cwd:R,cache:false,fix,ruleFilter:({ruleId})=>ruleId.startsWith('cm/'),overrideConfig:[{files:TS,plugins:{cm:plugin},rules:Object.fromEntries(Object.keys(rules).map(k=>['cm/'+k,'error']))}]});
const e0=mk(false),e1=mk(true);const files=JSON.parse(fs.readFileSync(list));let n=0;
for(const f of files){cur.file=f+':';const text=fs.readFileSync(R+f,'utf8');const [a]=await e0.lintText(text,{filePath:R+f});for(const m of a.messages){const k=m.ruleId??'fatal '+m.message;stats.applied[k]=(stats.applied[k]??0)+1}
  if(!a.messages.some(m=>m.fix))continue;const [b]=await e1.lintText(text,{filePath:R+f});if(b.output&&b.output!==text){const o=path.join(out,f);fs.mkdirSync(path.dirname(o),{recursive:true});fs.writeFileSync(o,b.output);n++}}
stats.skipped=Object.fromEntries(Object.entries(stats.skipped).map(([k,v])=>[k,v.size]));console.log(JSON.stringify({files:files.length,changed:n,...stats},null,1));
```

## codemod2.mjs

The corrected version, and the one to use: it leaves `assert.ok(x)` alone and drops the `?.` that a first `!== undefined` check makes unnecessary. It was run for measurement only, in the same way as the first.

<!-- prettier-ignore -->
```js
// usage: node codemod.mjs <list.json of repo-relative files> <outDir>   Reads the repo, writes only outDir.
import fs from 'node:fs';import path from 'node:path';import {createRequire} from 'node:module';
const R=process.cwd()+'/';const req=createRequire(R+'package.json');
const {ESLint}=req('eslint');const ts=req('typescript');const tse=req('@typescript-eslint/eslint-plugin').rules;const regexp=req('eslint-plugin-regexp').rules;
const [,,list,out]=process.argv;const stats={applied:{},skipped:{}};const cur={file:''};
const base=rule=>rule.meta?rule:rule.default;
/** The rule itself, but a report carries as its fix what `pick` gives, and a report without one is dropped. */
const wrap=(rule,pick)=>{rule=base(rule);return{meta:{...rule.meta,fixable:'code',hasSuggestions:false,defaultOptions:rule.meta.defaultOptions},create(context){
  const proxy=Object.create(context,{report:{value:d=>{const fix=pick(d,context);if(!fix)return;context.report({node:d.node,loc:d.loc,message:'x',fix})}}});return rule.create(proxy)}}};
const sug=id=>d=>d.suggest?.find(s=>s.messageId===id)?.fix;
const pure=n=>n.type==='Identifier'||n.type==='ThisExpression'||(n.type==='ChainExpression'&&pure(n.expression))||(n.type==='MemberExpression'&&pure(n.object)&&(!n.computed||n.property.type==='Literal'));
/** True where only the truthiness of the value is read: a condition, a statement, an object spread, a JSX child, assert.ok. */
function truthOnly(n){const p=n.parent;switch(p.type){
  case 'IfStatement':case 'WhileStatement':case 'DoWhileStatement':case 'ForStatement':case 'ConditionalExpression':return p.test===n;
  case 'UnaryExpression':return p.operator==='!';case 'ExpressionStatement':return true;
  case 'SpreadElement':return p.parent.type==='ObjectExpression'&&n.type==='LogicalExpression'&&n.operator==='&&';
  case 'JSXExpressionContainer':return p.parent.type!=='JSXAttribute'&&n.type==='LogicalExpression'&&n.operator==='&&';
  case 'CallExpression':return false&& p.arguments[0]===n&&/^(assert|assert\.ok|ok)$/.test(p.callee.type==='Identifier'?p.callee.name:p.callee.type==='MemberExpression'?`${p.callee.object.name}.${p.callee.property.name}`:'');
  case 'LogicalExpression':return p.operator!=='??'&&truthOnly(p);default:return false}}
const bool=wrap(tse['strict-boolean-expressions'],(d,c)=>{const id=d.messageId;const n=d.node;const str=id==='conditionErrorNullableString',num=id==='conditionErrorNullableNumber';if(!str&&!num)return;
  const sc=c.sourceCode,sv=sc.parserServices;const skip=k=>{const x=id+': '+k;(stats.skipped[x]??=new Set()).add(cur.file+n.range[0]);};
  if(!pure(n))return skip('impure expression');if(!truthOnly(n))return skip('value position');
  const inner=n.type==='ChainExpression'?n.expression:n;
  if(num&&!(inner.type==='MemberExpression'&&['length','size'].includes(inner.property.name)))return skip('number that may be NaN');
  const t=sv.program.getTypeChecker().getTypeAtLocation(sv.esTreeNodeToTSNodeMap.get(n));const fl=(t.isUnion()?t.types:[t]).reduce((a,x)=>a|x.flags,0);
  const vals=[];if(fl&ts.TypeFlags.Undefined)vals.push('undefined');if(fl&ts.TypeFlags.Null)vals.push('null');vals.push(str?"''":'0');
  const neg=n.parent.type==='UnaryExpression',tgt=neg?n.parent:n,j=neg?'||':'&&',pp=tgt.parent,x=sc.getText(n);
  const body=vals.map((v,i)=>`${i&&vals[0]==='undefined'?x.replaceAll('?.[','[').replaceAll('?.','.'):x} ${neg?'===':'!=='} ${v}`).join(` ${j} `);
  const wrapIt=(pp.type==='LogicalExpression'&&pp.operator!==j)||pp.type==='UnaryExpression';
  return f=>f.replaceText(tgt,wrapIt?`(${body})`:body)});
const own=create=>({meta:{type:'problem',fixable:'code',schema:[]},create});
const resolvers=own(c=>{const go=(holder,id,init)=>{if(init?.type!=='CallExpression'||c.sourceCode.getText(init.callee)!=='Promise.withResolvers')return;const a=init.typeArguments;if(!a||a.params.length!==1||a.params[0].type!=='TSVoidKeyword'||holder.typeAnnotation)return;
  c.report({node:init,message:'x',fix:f=>[f.insertTextAfter(id,': PromiseWithResolvers<void>'),f.remove(a)]})};
  return{VariableDeclarator:n=>{if(n.id.type==='Identifier')go(n.id,n.id,n.init)},PropertyDefinition:n=>go(n,n.key,n.value)}});
const voidUsing=own(c=>({'ExpressionStatement > UnaryExpression[operator="void"] > Identifier'(n){const st=n.parent.parent;let s=c.sourceCode.getScope(n),v;while(s&&!(v=s.set.get(n.name)))s=s.upper;const def=v?.defs[0];
  if(!def||def.type!=='Variable'||!/using$/.test(def.parent.kind)){(stats.skipped['void x; not a using declaration']??=new Set()).add(cur.file+n.range[0]);return}
  const t=c.sourceCode.text;let a=st.range[0];while(' \t'.includes(t[a-1]))a--;let b=st.range[1];if(t[a-1]==='\n'&&t[b]==='\n')b++;else a=st.range[0];
  c.report({node:n,message:'x',fix:f=>f.removeRange([a,b])})}}));
const rules={bool,resolvers,'void-using':voidUsing,'void-return':wrap(tse['strict-void-return'],sug('suggestAddVoidOp')),'catch-unknown':wrap(tse['use-unknown-in-catch-callback-variable'],d=>d.suggest?.find(s=>/addUnknownTypeAnnotation|wrongType/i.test(s.messageId))?.fix),capture:wrap(regexp['no-unused-capturing-group'],d=>d.suggest?.find(s=>/nonCaptur/i.test(s.messageId))?.fix)};
if(process.env.CHAIN)rules.chain=wrap(tse['no-unnecessary-condition'],sug('suggestRemoveOptionalChain'));
const plugin={rules};const TS=['**/*.ts','**/*.tsx','**/*.mts','**/*.cts'];
const mk=fix=>new ESLint({cwd:R,cache:false,fix,ruleFilter:({ruleId})=>ruleId.startsWith('cm/'),overrideConfig:[{files:TS,plugins:{cm:plugin},rules:Object.fromEntries(Object.keys(rules).map(k=>['cm/'+k,'error']))}]});
const e0=mk(false),e1=mk(true);const files=JSON.parse(fs.readFileSync(list));let n=0;
for(const f of files){cur.file=f+':';const text=fs.readFileSync(R+f,'utf8');const [a]=await e0.lintText(text,{filePath:R+f});for(const m of a.messages){const k=m.ruleId??'fatal '+m.message;stats.applied[k]=(stats.applied[k]??0)+1}
  if(!a.messages.some(m=>m.fix))continue;const [b]=await e1.lintText(text,{filePath:R+f});if(b.output&&b.output!==text){const o=path.join(out,f);fs.mkdirSync(path.dirname(o),{recursive:true});fs.writeFileSync(o,b.output);n++}}
stats.skipped=Object.fromEntries(Object.entries(stats.skipped).map(([k,v])=>[k,v.size]));console.log(JSON.stringify({files:files.length,changed:n,...stats},null,1));
```

## relint.mjs

It lints the changed copies in memory with the repo's own config, with autofix on or off, and reports type errors as `cm/tsc`. It was run for measurement only and writes its results outside the repo.

<!-- prettier-ignore -->
```js
// usage: node relint.mjs <list.json> <overlayDir|-> <out.json> <fix 0|1> [outDir]   Lints the overlay's text with the repo's own config, in memory, and reports type errors as cm/tsc.
import fs from 'node:fs';import path from 'node:path';import {createRequire} from 'node:module';
const R=process.cwd()+'/';const req=createRequire(R+'package.json');const {ESLint}=req('eslint');const ts=req('typescript');
const [,,list,over,json,fix,outDir]=process.argv;
const tsc={meta:{type:'problem',schema:[]},create(c){return{'Program:exit'(){const s=c.sourceCode.parserServices;if(!s?.program)return;const sf=s.program.getSourceFile(c.filename);if(!sf)return;
  for(const d of s.program.getSemanticDiagnostics(sf))c.report({loc:c.sourceCode.getLocFromIndex(Math.min(d.start??0,c.sourceCode.text.length)),message:`TS${d.code} `+ts.flattenDiagnosticMessageText(d.messageText,' ').slice(0,200).replaceAll('{{','{ {')})}}}};
const e=new ESLint({cwd:R,cache:false,fix:fix==='1',overrideConfig:[{files:['**/*.ts','**/*.tsx','**/*.mts','**/*.cts'],plugins:{cm:{rules:{tsc}}},rules:{'cm/tsc':'error','@typescript-eslint/no-explicit-any':'error','@typescript-eslint/no-non-null-assertion':'error'}}]});
const all=[];for(const f of JSON.parse(fs.readFileSync(list))){const o=over==='-'?'':path.join(over,f);const text=fs.readFileSync(o&&fs.existsSync(o)?o:R+f,'utf8');const [r]=await e.lintText(text,{filePath:R+f});
  if(outDir&&r.output){const p=path.join(outDir,f);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,r.output)}delete r.source;delete r.output;all.push(r)}
fs.writeFileSync(json,JSON.stringify(all));const c={};for(const m of all.flatMap(r=>r.messages))c[m.ruleId]=(c[m.ruleId]??0)+1;console.log(JSON.stringify(c));
```
