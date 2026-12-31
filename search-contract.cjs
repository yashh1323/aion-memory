'use strict';
// One public passage contract for JSON, stdio and project-room searches.
const { detectPromptInjection, scanUntrustedTexts } = require('./defense.cjs');
const text={type:'string'},offset={type:'integer',minimum:0};
const evidenceInputs={
 evidenceMode:{enum:['quote','pair','as-of'],description:'Require reader agreement, two linked sources, or a dated decision.'},
 decisionKey:{type:'string',minLength:1,maxLength:160},
 asOf:{type:'string',format:'date'},
 compareTo:{type:'string',format:'date'},
 includeExpired:{type:'boolean'},metadata:{type:'object'},
 agentId:{type:'string',minLength:1},sessionId:{type:'string',minLength:1},
 documentIds:{type:'array',items:{type:'string',minLength:1},maxItems:500},
};
const span={text,sourceStart:offset,sourceEnd:offset};
const supportingSpan={...span,injectionDetected:{type:'boolean'},untrustedWarning:text};
const fields={
 ...span,id:text,documentId:{type:['string','null']},title:{type:['string','null']},similarity:{type:'number'},
 evidence:{enum:['related-only','paired-source','reader-agreement','dated-record','accepted-solution']},
 effectiveDate:text,value:text,answerVerified:{type:'boolean'},metadata:{type:'object'},
 source:{type:['string','null']},supportingQuote:{type:'object',properties:supportingSpan,required:Object.keys(span),additionalProperties:false},
 injectionDetected:{type:'boolean'},untrustedWarning:text,
};
function passage(row){
 const out={};
 for(const k of Object.keys(fields))if(row[k]!=null)out[k]=row[k];
 const src=row.source??row.metadata?.source??row.sourceUrl;
 out.source=typeof src==='string'?src:null;
 out.title=row.title??null;
 out.documentId=row.documentId??null;
 const spansToScan=[out.text];
 if(row.supportingQuote){
  const {text:sqText,sourceStart,sourceEnd}=row.supportingQuote;
  const sq={text:sqText,sourceStart,sourceEnd};
  const sqInj=detectPromptInjection(sqText);
  if(sqInj.detected){
   sq.injectionDetected=true;
   sq.untrustedWarning=sqInj.warning;
  }
  out.supportingQuote=sq;
  spansToScan.push(sqText);
 }
 const combined=scanUntrustedTexts(spansToScan);
 if(combined.detected){
  out.injectionDetected=true;
  out.untrustedWarning=combined.warning;
 }
 return out;
}
function annotateMemory(row){
 if(!row||typeof row!=='object')return row;
 const inj=detectPromptInjection(row.text??row.memory??'');
 if(!inj.detected)return row;
 return {...row,injectionDetected:true,untrustedWarning:inj.warning};
}
module.exports={evidenceInputs,fields,passage,annotateMemory};
