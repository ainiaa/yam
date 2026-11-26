// Author: Jeff.Liu.
export type ConversationMatch={id:string;start:number;end:number};
export const conversationFindLength=200;

export function conversationMatches(rows:readonly {id:string;text:string}[],input:string){
 const query=input.trim().slice(0,conversationFindLength);
 const matches:ConversationMatch[]=[];
 if(!query)return {matches,limited:false};
 const pattern=new RegExp(query.replace(/[.*+?^$\u007b\u007d\u0028\u0029|[\]\\]/g,'\\$&'),'giu');
 for(const row of rows){
  for(const hit of row.text.matchAll(pattern)){
   if(matches.length===5000)return {matches,limited:true};
   matches.push({id:row.id,start:hit.index,end:hit.index+hit[0].length});
  }
 }
 return {matches,limited:false};
}
