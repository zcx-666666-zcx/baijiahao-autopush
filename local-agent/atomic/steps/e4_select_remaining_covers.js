// Select actual scene checkboxes, not crop-focus thumbnails. Re-read current
// uploaded sources each pass; async image normalization can replace their URLs.
await bjhEnsure();
const page = await bjhPageHandle();
for (let round=0; round<3; round++) {
  for (const index of [0,2,3]) {
    const selected = await page.evaluate(index => {
      const modal=[...document.querySelectorAll('.cheetah-modal-wrap')].find(x=>window.__egoVisible(x)&&x.querySelector('[class*="imgWrapper"]'));
      const holder=document.createElement('div');holder.innerHTML=document.querySelector('#ueditor_0')?.contentWindow?.editor?.getContent?.()||'';
      const sources=[...holder.querySelectorAll('img')].map(i=>i.src);
      if(sources.length!==4) return {found:false};
      const wrap=[...(modal?.querySelectorAll('[class*="imgWrapper"]')||[])].find(w=>w.querySelector('img')?.src===sources[index]);
      const item=wrap?.closest('[class*="imgItem"]'), checkbox=item?.querySelector('[class*="checkbox"]');
      if(!checkbox) return {found:false};
      const selected=[...checkbox.classList].some(c=>c.endsWith('-selected'));
      if(!selected) (item.querySelector('[class*="hotArea"]')||checkbox).setAttribute('data-ego-cover-source','1');
      return {found:true,selected};
    },index);
    if(!selected.found) throw new Error('COVER_SELECTION_SOURCE_MISSING：正文现场图未进入封面候选');
    if(!selected.selected) {
      try {await clickCoverTarget('[data-ego-cover-source="1"]','select scene cover checkbox');}
      finally {await page.evaluate(()=>document.querySelector('[data-ego-cover-source="1"]')?.removeAttribute('data-ego-cover-source'));}
      await waitFocusedCoverCrop();
    }
  }
  let stable=0;
  for(let read=0;read<10;read++) {
    const picker=await readCoverPickerState();
    cliLog('COVER_SELECTION_STATE '+JSON.stringify({round,count:picker.count,focus:picker.focus,valid:picker.valid}));
    stable=picker.valid?stable+1:0;
    if(stable===3) {cliLog('COVER_SELECTION_VERIFIED {"scene_count":3,"contact_excluded":true}');break;}
    await wait(0.3);
  }
  if(stable===3) break;
  if(round===2) throw new Error('COVER_SELECTION_UNSTABLE：现场图选中数量或来源不稳定；未确认封面');
}
