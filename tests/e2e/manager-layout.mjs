/** Optional synthetic real-renderer QA. No provider, account or network access. */
import {build} from 'esbuild';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const {chromium,firefox}=await import(process.env.PLAYWRIGHT_MODULE??'playwright-core');
const engine=process.env.BROWSER_ENGINE==='firefox'?firefox:chromium;
const executablePath=process.env.BROWSER_EXECUTABLE;
if(!executablePath)throw new Error('Set BROWSER_EXECUTABLE to an installed Chromium/Firefox executable. No browser download.');
const dir=await mkdtemp(join(tmpdir(),'perch-console-layout-'));
let browser;
try{
  await build({entryPoints:['tests/e2e/manager-fixture.ts'],bundle:true,outfile:join(dir,'fixture.js'),format:'iife',logLevel:'silent'});
  await writeFile(join(dir,'index.html'),'<!doctype html><html><body><textarea id="native-source" aria-label="Native fixture source">Untouched native draft</textarea><script src="fixture.js"></script></body></html>');
  browser=await engine.launch({headless:true,executablePath,...(engine===chromium?{args:['--no-sandbox','--disable-dev-shm-usage']}:{})});
  const report=[];
  for(const viewport of [{width:1440,height:900},{width:1024,height:768},{width:390,height:844}]){
    const page=await browser.newPage({viewport});
    await page.route('**/*',route=>route.request().url().startsWith('file:')?route.continue():route.abort());
    for(const rows of [30,50]){
      await page.goto(pathToFileURL(join(dir,'index.html')).href+'?rows='+rows);
      await page.getByRole('dialog').waitFor();
      await page.getByText('Up to date.',{exact:true}).waitFor();
      for(const tab of ['Home','Workspaces','Connectors','Activity','Recovery','Settings']){
        await page.getByRole('tab',{name:tab,exact:true}).click();
        await page.getByRole('tab',{name:tab,exact:true}).getAttribute('aria-selected').then(v=>assert.equal(v,'true'));
        if(tab==='Workspaces'){
          const table=page.getByRole('table',{name:'Workspaces',exact:true});await table.waitFor();
          assert.equal(await table.locator('tbody tr:not(.compact-expanded)').count(),rows);
          const calls=await page.evaluate(()=>window.perchFixtureRequests.length);
          await page.getByRole('textbox',{name:'Filter Workspaces'}).fill('Workspace 01');
          assert.equal(await table.locator('tbody tr:not(.compact-expanded)').count(),1);
          await page.getByRole('textbox',{name:'Filter Workspaces'}).fill('');
          assert.equal(await page.evaluate(()=>window.perchFixtureRequests.length),calls);
        }
        if(tab==='Connectors')await page.getByRole('button',{name:'Approve exact request'}).waitFor();
        if(tab==='Activity')await page.getByText('Operation operation-0',{exact:true}).waitFor();
        if(tab==='Settings'){
          await page.getByRole('button',{name:'Load approved fetch hosts'}).click();
          await page.getByRole('textbox',{name:'Exact approved public hostnames'}).fill(Array.from({length:64},(_,i)=>'assets-'+i+'.trusted.net').join('\n'));
        }
        const metrics=await page.evaluate(()=>{
          const root=document.querySelector('[data-perch-mcp-operator]').shadowRoot,d=root.querySelector('dialog'),b=root.querySelector('.content'),br=b.getBoundingClientRect();
          const rs=[...root.querySelectorAll('table[aria-label="Workspaces"] tbody tr:not(.compact-expanded)')].map(x=>x.getBoundingClientRect());
          return {dialogScroll:d.scrollHeight,dialogClient:d.clientHeight,contentWidth:b.clientWidth,contentScrollWidth:b.scrollWidth,rows:rs.length,maxRowHeight:Math.max(0,...rs.map(r=>r.height)),visibleRows:rs.filter(r=>r.top>=br.top&&r.bottom<=br.bottom).length};
        });
        assert.ok(metrics.dialogScroll<=metrics.dialogClient+1,JSON.stringify(metrics));
        assert.ok(metrics.contentScrollWidth<=metrics.contentWidth+1,JSON.stringify(metrics));
        if(tab==='Workspaces'){
          assert.equal(metrics.rows,rows);
          assert.ok(metrics.visibleRows>=(viewport.width===1440?8:viewport.width===1024?6:1),JSON.stringify(metrics));
          if(viewport.width===1440)assert.ok(metrics.maxRowHeight<=64,JSON.stringify(metrics));
        }
        if(process.env.SCREENSHOT_DIR)await page.screenshot({path:join(process.env.SCREENSHOT_DIR,`console-${tab.toLowerCase()}-${viewport.width}-${rows}.png`)});
        report.push({viewport,rows,tab,metrics});
      }
      const settings=page.getByRole('tab',{name:'Settings'});await settings.focus();await settings.press('Home');
      assert.equal(await page.getByRole('tab',{name:'Home',exact:true}).getAttribute('aria-selected'),'true');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.getByRole('tab',{name:'Workspaces',exact:true}).getAttribute('aria-selected'),'true');
      await page.keyboard.press('End');
      assert.equal(await settings.getAttribute('aria-selected'),'true');
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('dialog').count(),0);
      const native=page.getByRole('textbox',{name:'Native fixture source'});assert.equal(await native.inputValue(),'Untouched native draft');await native.fill('Native editing works');
      await page.getByRole('button',{name:/Perch MCP/}).click();await page.getByRole('dialog').waitFor();await page.getByRole('button',{name:'Close',exact:true}).click();
      assert.equal(await page.evaluate(()=>document.querySelector('[data-perch-mcp-operator]').shadowRoot.activeElement?.className),'launcher');
      assert.ok(await page.evaluate(()=>window.perchFixtureRequests.every(x=>x.startsWith('GET '))));
    }
    await page.close();
  }
  console.log(JSON.stringify({tier:'Synthetic renderer; not real Firefox/Perchance qualification',browserVersion:browser.version(),report},null,2));
}finally{await browser?.close();await rm(dir,{recursive:true,force:true});}
