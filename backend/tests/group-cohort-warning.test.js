const fs=require('fs');
const src=fs.readFileSync(require('path').join(__dirname,'..','public','AdminDashboard.html'),'utf8');
const pick=(name)=>{const i=src.indexOf('function '+name+'(');let d=0,j=src.indexOf('{',i);for(let k=j;k<src.length;k++){if(src[k]==='{')d++;else if(src[k]==='}'){d--;if(!d)return src.slice(i,k+1);}}};
eval(['groupCohortCounts','groupMainCohort'].map(pick).join('\n'));
const block=src.slice(src.indexOf('  if (cohort && g && !overwrite && cohort !== groupMainCohort(g))'), src.indexOf('  if (!nameChanged && !cohortChange) { cancelGroupRename(); return; }'));
const run=(g,cohort,overwrite)=>{let toast=null;const showToast=(m)=>{toast=m;return 'stopped'};const f=new Function('g','cohort','overwrite','showToast','groupMainCohort',block+'\nreturn "go";');return [f(g,cohort,overwrite,showToast,groupMainCohort),toast];};
const mk=(...c)=>({trainees:c.map(x=>({cohort_name:x}))});
const mixed=mk(...Array(18).fill('Group A'),'Group B');
const cases=[
 ['mixed, typed B, box off -> stop', run(mixed,'Group B',false)[0]==='stopped'],
 ['warning names 18 trainees', /^18 trainees/.test(run(mixed,'Group B',false)[1])],
 ['mixed, typed B, box on -> go', run(mixed,'Group B',true)[0]==='go'],
 ['mixed, left A (rename only) -> go', run(mixed,'Group A',false)[0]==='go'],
 ['all empty, typed B, box off -> go', run(mk(null,null),'Group B',false)[0]==='go'],
 ['empty cohort field -> go', run(mixed,'',false)[0]==='go'],
 ['one other trainee -> singular', /^1 trainee already has/.test(run(mk('Group A',null),'Group B',false)[1])],
];
let bad=0;for(const [n,ok] of cases){console.log(ok?'PASS':'FAIL',n);if(!ok)bad++;}process.exit(bad?1:0);
