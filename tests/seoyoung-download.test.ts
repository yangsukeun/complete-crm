import {afterEach,expect,test,vi} from 'vitest';
import {initialState} from '../src/lib/seoyoung/settlement';
import {exportSettlement} from '../src/lib/seoyoung/export';
import {prepareSettlementDownload,tryAutoDownload} from '../src/lib/seoyoung/download';
import * as XLSX from 'xlsx';

afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});

test('generated XLSX opens and its persistent URL contains the same bytes',async()=>{
 const file=await exportSettlement(initialState('2026-11'));
 const {url,filename}=prepareSettlementDownload(file,'서영이앤티_2026-11_검토중.xlsx');
 try {
  const res=await fetch(url);
  expect(res.headers.get('content-type')).toContain('spreadsheetml');
  expect(XLSX.read(await res.arrayBuffer(),{type:'array'}).Sheets['거래명세표'].G8.v).toBe('2026-11');
  expect(filename).toMatch(/\.xlsx$/);
 } finally { URL.revokeObjectURL(url); }
});
test('attempts auto download using a mounted anchor and preserves its URL on blocking',()=>{
 const remove=vi.fn(), click=vi.fn(()=>{throw Error('blocked');}), appendChild=vi.fn();
 const anchor={remove,click,href:'',download:'',hidden:false};
 vi.stubGlobal('document',{createElement:()=>anchor,body:{appendChild}});
 const revoke=vi.spyOn(URL,'revokeObjectURL');
 tryAutoDownload({url:'blob:verified',filename:'file.xlsx'});
 expect(appendChild).toHaveBeenCalledWith(anchor);
 expect(anchor.href).toBe('blob:verified');
 expect(anchor.download).toBe('file.xlsx');
 expect(click).toHaveBeenCalledOnce();
 expect(remove).toHaveBeenCalledOnce();
 expect(revoke).not.toHaveBeenCalled();
});

test('writes print setup in the SpreadsheetML order required by Excel',async()=>{
 const {default:JSZip}=await import('jszip');
 const file=await exportSettlement(initialState('2026-11'));
 const zip=await JSZip.loadAsync(file);
 const xml=await zip.file('xl/worksheets/sheet1.xml')!.async('string');
 expect(xml).toMatch(/<pageMargins\b[^>]*\/>\s*<pageSetup\b[^>]*paperSize="9"[^>]*orientation="portrait"[^>]*\/>\s*<ignoredErrors>/);
 expect(xml.match(/<pageSetup\b/g)).toHaveLength(1);
});
