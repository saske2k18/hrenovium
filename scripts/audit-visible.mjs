// Runs in the inspected WebUI. Keep only counts. Do not copy credentials,
// internal reports, file paths or text from a page into the result.
export function visibleSignals() {
  const counts = {brandMentions:0, markedImages:0, brokenImages:0, unnamedButtons:0, blankSymbols:0};
  const visible = el => {
    const rect=el.getBoundingClientRect();
    return rect.width>0 && rect.height>0 && rect.left<innerWidth && rect.right>0 &&
      rect.top<innerHeight && rect.bottom>0 &&
      el.checkVisibility({opacityProperty:true,visibilityProperty:true});
  };
  function scan(root) {
    for(const el of root.querySelectorAll('*')) {
      if(el.shadowRoot) scan(el.shadowRoot);
      if(el.matches('script,style,template,noscript,svg,meta,link')) continue;
      const mark=/\bChromium\b/i;
      if([...el.childNodes].some(n=>n.nodeType===3 && mark.test(n.nodeValue)) && visible(el)) ++counts.brandMentions;
      if(el.localName==='img' && visible(el)) {
        if(mark.test(el.alt)) ++counts.markedImages;
        if(el.hasAttribute('src') && el.complete && !el.naturalWidth) ++counts.brokenImages;
      }
      if(el.matches('button,cr-icon-button,[role=button]') && visible(el) &&
        !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !el.title &&
        !el.innerText?.trim() && !el.labels?.length && !el.querySelector('img[alt],title') &&
        el.getAttribute('aria-hidden')!=='true' && !(el.getRootNode().host?.hasAttribute('aria-label')) &&
        ![...el.querySelectorAll('slot')].some(s=>s.assignedNodes({flatten:true}).some(n=>n.textContent?.trim()))) ++counts.unnamedButtons;
      if(el.localName==='cr-icon' && el.getAttribute('icon') && visible(el) &&
        !el.shadowRoot?.querySelector('svg') && !el.querySelector('svg') &&
        getComputedStyle(el).maskImage==='none' && getComputedStyle(el).backgroundImage==='none') ++counts.blankSymbols;
    }
  }
  scan(document);
  return {...counts, brandInTitle:/\bChromium\b/i.test(document.title)};
}

// Narrow windows exercise a snapped desktop viewport. Never use mobile emulation.
export function desktopCases(name, compact=false) {
  if(name==='@popup')return [[348,640,'light'],[348,640,'dark']];
  if(/panel|top-chrome/.test(name))return [[414,760,'light'],[390,740,'dark']];
  return [[1200,760,'light'],[1440,900,'dark'],...(compact?[[616,740,'split']]:[])];
}
