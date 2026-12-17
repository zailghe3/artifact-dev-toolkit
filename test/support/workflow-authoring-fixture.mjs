export function revisionTransfer(publish=false) {
  const agent = (id, version=1, context) => ({
    id,blockType:'agent',blockVersion:version,config:{agentId:id,...(context && {context})},
  });
  const nodes = [
    agent('framer'),publish?agent('router',2,{publishOutput:true}):agent('router'),
    agent('architect',2,{includeNodeOutputs:['router'],publishOutput:true,includeRunInput:false}),
    agent('challenger'),
    {id:'revise',blockType:'condition',blockVersion:1,config:{operator:'contains',value:'REVISE: YES'}},
    agent('finish'),
  ];
  const edges = nodes.slice(1).map(({id},i)=>({id:'edge-'+i,source:nodes[i].id,target:id,
    ...(id==='finish' && {sourcePort:'false'})}));
  edges.push({id:'revision',source:'revise',sourcePort:'true',target:'architect'});
  return {format:'adt-workflow-transfer',version:1,definition:{
    schemaVersion:2,id:'revision',name:'Revision',description:'',status:'draft',nodes,edges,
    limits:{maxStepExecutions:32},executionPolicy:'read-only',
  },layout:{schemaVersion:1,workflowId:'revision',positions:{router:{x:240,y:80}},viewport:{x:0,y:0,zoom:1}}};
}
