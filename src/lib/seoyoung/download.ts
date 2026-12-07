const mime='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export function prepareSettlementDownload(data:Uint8Array,filename:string) {
 const url=URL.createObjectURL(new Blob([new Uint8Array(data)],{type:mime}));
 return {url,filename};
}

export function tryAutoDownload({url,filename}:{url:string;filename:string}) {
 const link=document.createElement('a');
 link.href=url;
 link.download=filename;
 link.hidden=true;
 try{
  document.body.appendChild(link);
  link.click();
 }catch{
  // The visible link remains available if this browser blocks automatic downloads.
 }finally{
  link.remove();
 }
}
