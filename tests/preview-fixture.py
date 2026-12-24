"""Test the actual iframe JS in Chromium against the Serpent dialog messages."""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("CHROMIUM", "/usr/bin/chromium"), args=["--no-sandbox"])
    page = browser.new_page(viewport={"width": 1080, "height": 720})
    page.goto((root / "entry/ui/preview.html").as_uri())
    page.evaluate("""() => {
      window.fixtureResults=[];
      window.addEventListener('message', e=> {
        if(e.data?.type==='plugin-ui.dialog-complete')window.fixtureResults.push(e.data.result);
      });
      window.postMessage({type:'plugin-ui.dialog-payload',payload:{
        summary:{analyzed:3,skipped:0,cacheHits:2,exactReuses:1,decoded:0,cacheAvailable:true,cacheSaved:true,exactOnly:true},
        groups:[{items:[
          {id:'a',assetId:'a',name:'first.bmp',width:64,height:64,byteSize:123,sharpness:1,score:100,keep:true,hamming:0,exact:true},
          {id:'b',assetId:'b',name:'copy.bmp',width:64,height:64,byteSize:123,sharpness:1,score:100,keep:false,hamming:0,exact:true}
        ]}]
      }},'*');
    }""")
    page.locator(".card").first.wait_for()
    assert "缓存命中 2 张" in page.locator(".summary").inner_text()
    assert "实际解码 0 张" in page.locator(".summary").inner_text()
    assert page.get_by_text("完全相同（SHA-256）", exact=True).count() == 1
    page.locator(".card input").nth(1).uncheck()
    page.evaluate("window.postMessage({type:'plugin-ui.dialog-request-submit'},'*')")
    page.wait_for_function("window.fixtureResults.length===1")
    assert page.evaluate("window.fixtureResults[0]") == {"confirmed": True, "selectedIds": ["a"]}
    print("PASS preview stats, exact badge and native submit selection")
    browser.close()
