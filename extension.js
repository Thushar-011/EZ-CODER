// extension.js - Unified Extension (EZCoder + Roadmap Generator)
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const { callEZCoderAPI } = require("./colabAPI");
const fetch = require("node-fetch");
const puppeteer = require("puppeteer-core");
const acorn = require("acorn");

const WEBVIEW_FOLDER = "webview";

// Keep a reference to the active CodeViz panel so commands can post messages to it
let globalCodeVizPanel = null;

// Server health check on startup
async function checkRoadmapServerHealth() {
    try {
        const response = await fetch('http://localhost:5178/health', { timeout: 2000 });
        if (response.ok) {
            console.log("[Extension] ✅ Roadmap server is running on http://localhost:5178");
            return true;
        }
    } catch (err) {
        console.warn("[Extension] ⚠️ Roadmap server not available at localhost:5178");
        console.warn("[Extension]    Start it with: cd roadmap-generator/server && npm install && node index.js");
    }
    return false;
}

// PDF generation using puppeteer-core
async function generatePdfFromHtml(htmlContent) {
    console.log("[PDF] Starting PDF generation with puppeteer-core");
    
    let browser = null;
    
    try {
        // Try to find Chrome/Chromium executable
        let executablePath;
        
        // Check common locations on Windows
        const possiblePaths = [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`,
            'C:\\Program Files\\Chromium\\Application\\chrome.exe',
            '/usr/bin/google-chrome',
            '/usr/bin/chromium',
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        ];
        
        for (const checkPath of possiblePaths) {
            if (fs.existsSync(checkPath)) {
                executablePath = checkPath;
                console.log("[PDF] Found Chrome at:", executablePath);
                break;
            }
        }
        
        if (!executablePath) {
            throw new Error("Chrome/Chromium not found. Please install Google Chrome or Chromium.");
        }
        
        // Launch puppeteer with system Chrome
        browser = await puppeteer.launch({
            executablePath: executablePath,
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage'
            ]
        });
        
        console.log("[PDF] Browser launched");
        
        // Create a new page and set content
        const page = await browser.newPage();
        console.log("[PDF] Page created, setting HTML content");
        
        await page.setContent(htmlContent, { waitUntil: 'networkidle0' });
        
        // Generate PDF with A4 format
        console.log("[PDF] Generating PDF");
        const pdfBuffer = await page.pdf({
            format: 'A4',
            printBackground: true,
            margin: {
                top: '20px',
                bottom: '20px',
                left: '20px',
                right: '20px'
            }
        });
        
        console.log("[PDF] PDF generated successfully, size:", pdfBuffer.length, "bytes");
        
        await page.close();
        await browser.close();
        
        return pdfBuffer;
    } catch (err) {
        console.error("[PDF] Error during PDF generation:", err.message);
        if (browser) await browser.close().catch(() => {});
        throw new Error("PDF generation failed: " + err.message);
    }
}

// Message command constants - keep here to change centrally
const CMD_OPEN_ROADMAP = "open.roadmap"; // message from chat webview to open roadmap
const LEGACY_OPEN_ROADMAP = "openRoadmap"; // older name kept for compatibility
const CMD_ROADMAP_GENERATE = "roadmap.generate"; // message from roadmap webview to request generation
const CMD_ROADMAP_EXPORT = "roadmap.export"; // message from roadmap webview to export as PDF

function getNonce() {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let s = "";
    for (let i = 0; i < 32; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
}

class EZCoderProvider {
    constructor(context) {
        this.context = context;
    }

    resolveWebviewView(webviewView) {
        this.webviewView = webviewView;
        const webview = webviewView.webview;

        webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.file(path.join(this.context.extensionPath, WEBVIEW_FOLDER)),
            ]
        };

        // Load HTML
        const htmlPath = path.join(
            this.context.extensionPath,
            WEBVIEW_FOLDER,
            "chat.html"
        );
        let html = fs.readFileSync(htmlPath, "utf8");

        const cssUri = webview.asWebviewUri(
            vscode.Uri.file(path.join(this.context.extensionPath, WEBVIEW_FOLDER, "chat.css"))
        );
        const jsUri = webview.asWebviewUri(
            vscode.Uri.file(path.join(this.context.extensionPath, WEBVIEW_FOLDER, "chat.js"))
        );

        html = html
            .replace("{{cssPath}}", cssUri)
            .replace("{{jsPath}}", jsUri);

        webview.html = html;

        //---------------------------------------------------------------------
        // MESSAGE HANDLING
        //---------------------------------------------------------------------
        webview.onDidReceiveMessage(async (msg) => {
         
            if (msg.command === "sendMessage" && msg.text.trim() === "p2") {
                const prompt = "Continue the previous answer. Continue exactly where you stopped.";
                const response = await callEZCoderAPI(prompt);

                webview.postMessage({
                    command: "addCode",
                    code: response
                });
                return;
            }

            // Support both new and legacy command names for opening the roadmap
            if (msg.command === CMD_OPEN_ROADMAP || msg.command === LEGACY_OPEN_ROADMAP) {
                openRoadmapGenerator(this.context);
                return;
            }

            try {
                // Support a helper message for webviews that want the host to run a registered command.
                if (msg.command === 'executeCommand' && msg.commandToRun) {
                    try {
                        await vscode.commands.executeCommand(msg.commandToRun);
                    } catch (e) {
                        console.error('Failed to execute command from webview:', msg.commandToRun, e);
                    }
                    return;
                }
                //-----------------------------------------------------------------
                // SEND BUTTON = EXPLAIN MODE
                //-----------------------------------------------------------------
                if (msg.command === "sendMessage") {
                    const prompt =
                        `Explain the following concept in a short, complete, and structured way.
                       Keep the answer concise but complete.
                       Do NOT repeat the prompt.

Concept: ${msg.text}`;

                    const response = await callEZCoderAPI(prompt);

                    webview.postMessage({
                        command: "addExplanation",
                        explanation: response,
                        originalQuery: msg.text,
                    });
                    return;
                }

                //-----------------------------------------------------------------
                // PSEUDOCODE
                //-----------------------------------------------------------------
                if (msg.command === "generatePseudocode") {
                    const prompt =
                        `Write short but COMPLETE pseudocode for the following concept.
Use clear steps.
Do NOT write real code.
Do NOT add explanations.

Concept: ${msg.concept}`;

                    const response = await callEZCoderAPI(prompt);

                    webview.postMessage({
                        command: "addCode",
                        code: response
                    });
                    return;
                }

                //-----------------------------------------------------------------
                // CODE GENERATION
                //-----------------------------------------------------------------
                if (msg.command === "generateCode") {
                    const prompt =
                        `Write short but COMPLETE ${msg.language} code for the following concept.
Keep it simple.
Include only required imports.
Do NOT add comments or explanations.

Concept: ${msg.concept}`;

                    const response = await callEZCoderAPI(prompt);

                    webview.postMessage({
                        command: "addCode",
                        code: response
                    });
                    return;
                }

                //-----------------------------------------------------------------
                // CLEAR
                //-----------------------------------------------------------------
                if (msg.command === "clearChat") {
                    webview.postMessage({ command: "clearChat" });
                }

            } catch (err) {
                webview.postMessage({
                    command: "addExplanation",
                    explanation: "Error: " + err.message,
                    originalQuery: ""
                });
            }
        });
    }
}

/**
 * Open Roadmap Generator in a new panel
 */
function openRoadmapGenerator(context) {
    const panel = vscode.window.createWebviewPanel(
        "roadmapGenerator",
        "Roadmap Generator",
        vscode.ViewColumn.One,
        {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(context.extensionUri, "roadmap-generator", "media"),
                vscode.Uri.joinPath(context.extensionUri, "roadmap-generator", "webview"),
            ],
        }
    );

    panel.webview.html = getRoadmapWebviewContent(panel.webview, context);

    // Store context and latest HTML for PDF export
    const panelState = {
        context: context,
        latestHtml: null
    };

    // Listen for messages from roadmap webview (e.g., generation requests)
    panel.webview.onDidReceiveMessage(async (msg) => {
        try {
            if (!msg || !msg.command) return;

            if (msg.command === CMD_ROADMAP_GENERATE) {
                // msg.data may contain projectName and scope
                const data = msg.data || {};
                const projectName = data.projectName || data.project || "Project";
                const scope = data.scope || data.level || "general";

                console.log("[Roadmap] Received generate request - project:", projectName, "scope:", scope);

                // Build prompt for internal server (which uses Gemini)
                const prompt = 'You are an expert course and roadmap designer. Create a comprehensive, structured learning roadmap for "' + projectName + '" targeted at "' + scope + '" learners. Output clean, valid HTML with <h2> title, <h3>phase</h3> headers, and <ul><li> bullet lists. Include clickable resource links (use full URLs starting with https://). Add estimated duration for each section. Keep descriptions concise but actionable. Include prerequisites and recommended tools.';

                console.log("[Roadmap] Sending prompt to internal server at localhost:5178");
                
                try {
                    const response = await fetch('http://localhost:5178/generate', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ prompt: prompt })
                    });

                    console.log("[Roadmap] Server response status:", response.status);
                    console.log("[Roadmap] Server response content-type:", response.headers.get('content-type'));

                    const responseText = await response.text();
                    console.log("[Roadmap] Server response body (first 500 chars):", responseText.slice(0, 500));

                    let data_res;
                    try {
                        data_res = JSON.parse(responseText);
                    } catch (parseErr) {
                        console.error("[Roadmap] Failed to parse server response as JSON");
                        const errHtml = '<div class="rg-error"><strong>Server Error:</strong> The roadmap server returned invalid response. It may not be running or may have encountered an error.<br/>Response: ' + escapeHtml(responseText.slice(0, 200)) + '</div>';
                        panel.webview.postMessage({ command: 'roadmap.result', html: errHtml });
                        vscode.window.showErrorMessage('Roadmap server error: Invalid response. Make sure roadmap-generator/server is running and responding correctly.');
                        return;
                    }
                    
                    if (!response.ok || !data_res.ok) {
                        const errMsg = data_res.error || 'Unknown server error';
                        console.error("[Roadmap] Server error:", errMsg);
                        const errHtml = '<div class="rg-error"><strong>Roadmap Generation Error:</strong><pre>' + escapeHtml(errMsg) + '</pre></div>';
                        panel.webview.postMessage({ command: 'roadmap.result', html: errHtml });
                        vscode.window.showErrorMessage('Roadmap error: ' + errMsg);
                        return;
                    }

                    const roadmapText = data_res.text;
                    if (!roadmapText) {
                        console.error("[Roadmap] Server returned no text");
                        const errHtml = '<div class="rg-error"><strong>Error:</strong> Server returned empty response</div>';
                        panel.webview.postMessage({ command: 'roadmap.result', html: errHtml });
                        return;
                    }

                    console.log("[Roadmap] Received roadmap text (" + roadmapText.length + " chars)");

                    // Wrap the response in a container div for styling
                    const html = '<div class="rg-generated">' + roadmapText + '</div>';
                    panelState.latestHtml = html;

                    panel.webview.postMessage({ command: 'roadmap.result', html: html });
                    vscode.window.showInformationMessage("Roadmap generated successfully! Click Export to save as PDF.");
                } catch (err) {
                    console.error("[Roadmap] Failed to connect to internal server:", err.message);
                    const errHtml = '<div class="rg-error"><strong>Error:</strong> Could not connect to roadmap server at localhost:5178.<br/>Make sure the server is running. To start it:<br/><code>cd roadmap-generator/server && npm install && node index.js</code><br/><pre>' + escapeHtml(err.message) + '</pre></div>';
                    panel.webview.postMessage({ command: 'roadmap.result', html: errHtml });
                    vscode.window.showErrorMessage('Roadmap error: Could not connect to server at localhost:5178. Start it with: cd roadmap-generator/server && npm install && node index.js');
                }
                return;
            }

            if (msg.command === CMD_ROADMAP_EXPORT) {
                if (!panelState.latestHtml) {
                    vscode.window.showWarningMessage("No roadmap generated yet. Please generate a roadmap first.");
                    return;
                }

                try {
                    console.log("[Roadmap] Starting PDF export");
                    
                    const style = '<style>body { font-family: Arial, sans-serif; margin: 20px; line-height: 1.6; } h2 { color: #333; margin-top: 30px; } h3 { color: #555; margin-top: 20px; } ul { margin: 10px 0; } li { margin: 5px 0; } a { color: #0066cc; text-decoration: none; } a:hover { text-decoration: underline; } .rg-generated { padding: 10px; } pre { background: #f5f5f5; padding: 10px; overflow-x: auto; }</style>';
                    const fullHtml = '<!DOCTYPE html><html><head><meta charset="utf-8"/>' + style + '</head><body>' + panelState.latestHtml + '</body></html>';

                    console.log("[Roadmap] Generating PDF from HTML");
                    const pdfBuffer = await generatePdfFromHtml(fullHtml);

                    // Prompt user to save file
                    const fileName = 'roadmap-' + Date.now() + '.pdf';
                    const uri = await vscode.window.showSaveDialog({
                        defaultUri: vscode.Uri.file(fileName),
                        filters: { 'PDF': ['pdf'] }
                    });

                    if (!uri) {
                        console.log("[Roadmap] Export cancelled by user");
                        return;
                    }

                    console.log("[Roadmap] Writing PDF to:", uri.fsPath);
                    await vscode.workspace.fs.writeFile(uri, pdfBuffer);

                    vscode.window.showInformationMessage('Roadmap exported to: ' + uri.fsPath);
                    console.log("[Roadmap] PDF export successful");
                } catch (err) {
                    console.error("[Roadmap] PDF export failed:", err);
                    vscode.window.showErrorMessage('PDF export failed: ' + err.message);
                }
                return;
            }
        } catch (err) {
            console.error("[Roadmap] Error:", err);
            vscode.window.showErrorMessage('Roadmap error: ' + err.message);
            panel.webview.postMessage({ command: 'roadmap.result', html: '<div class="rg-error"><strong>Error:</strong> ' + escapeHtml(err.message) + '</div>' });
        }
    });
}

function escapeHtml(str){
    if(!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Get roadmap generator webview HTML
 */
function getRoadmapWebviewContent(webview, context) {
        // Serve the redesigned roadmap webview HTML (roadmap-generator/webview/index.html)
        const webviewHtmlPath = path.join(context.extensionPath, 'roadmap-generator', 'webview', 'index.html');
        let html = fs.readFileSync(webviewHtmlPath, 'utf8');

        // Map local resources to webview URIs
        const nonce = getNonce();
        const cssLocal = webview.asWebviewUri(vscode.Uri.file(path.join(context.extensionPath, 'roadmap-generator', 'webview', 'index.css'))).toString();
        const jsLocal = webview.asWebviewUri(vscode.Uri.file(path.join(context.extensionPath, 'roadmap-generator', 'webview', 'index.js'))).toString();
        const mediaAssetsBase = webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'roadmap-generator', 'media', 'assets')).toString();

        // Replace relative references in the HTML to use webview URIs
        html = html.replace(/href="\.\/index.css"/g, `href="${cssLocal}"`);
        html = html.replace(/src="\.\/index.js"/g, `src="${jsLocal}" nonce="${nonce}"`);
        // Replace any /assets/... references to the packaged media assets folder
        html = html.replace(/\/(assets)\//g, `${mediaAssetsBase}/`);

        // Inject a strict CSP in the head (preserve other head contents)
        const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src http://localhost:5178;" />`;
        html = html.replace(/<head>/i, `<head>\n    ${cspMeta}`);

        return html;
}

    /**
     * Open CodeViz webview panel wrapper
     * This loads static assets from the bundled CodeViz extension under `codeviz/codeviz/media`
     * without modifying CodeViz source files. It rewrites asset URIs with webview.asWebviewUri.
     */
    function openCodeVizPanel(context) {
        // If panel already open, reveal and return
        if (globalCodeVizPanel) {
            try { globalCodeVizPanel.reveal(vscode.ViewColumn.One); } catch (e) {}
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            "unified.codeviz",
            "CodeViz",
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                localResourceRoots: [
                    vscode.Uri.joinPath(context.extensionUri, 'codeviz', 'codeviz', 'media')
                ]
            }
        );

        const codevizRoot = path.join(context.extensionPath, 'codeviz', 'codeviz');
        if (!fs.existsSync(codevizRoot)) {
            const msg = `CodeViz files not found at ${codevizRoot}`;
            console.error('[CodeViz] ' + msg);
            vscode.window.showErrorMessage('CodeViz integration failed: codeviz/codeviz not found.');
            panel.dispose();
            return;
        }

        const mediaDir = path.join(codevizRoot, 'media');
        const webviewJsPath = path.join(mediaDir, 'webview.js');
        const cssPath = path.join(mediaDir, 'webview.css');
        const mainLib = path.join(mediaDir, 'viz.full.render.js');
        const workerLib = path.join(mediaDir, 'graphviz.dist.js');

        if (!fs.existsSync(webviewJsPath) || !fs.existsSync(cssPath)) {
            console.error('[CodeViz] Required media files missing in ' + mediaDir);
            vscode.window.showErrorMessage('CodeViz integration failed: missing media/webview.js or media/webview.css');
            panel.dispose();
            return;
        }

        // Detect optional server presence (inform developer)
        const codevizServerPath = path.join(context.extensionPath, 'codeviz', 'codeviz', 'server');
        if (fs.existsSync(codevizServerPath)) {
            const envPath = path.join(codevizServerPath, '.env');
            const indexPath = path.join(codevizServerPath, 'index.js');
            if (fs.existsSync(envPath) || fs.existsSync(indexPath)) {
                console.debug('[CodeViz] Detected codeviz/server. If CodeViz requires a backend, start it separately:');
                console.debug(`  cd ${codevizServerPath} && npm install && node index.js`);
            }
        }

        const webview = panel.webview;
        // Store global reference and clear when disposed
        globalCodeVizPanel = panel;
        panel.onDidDispose(() => {
            globalCodeVizPanel = null;
        });

        // Initialize ready state (cast to any to allow dynamic properties)
        const panelAny = /** @type {any} */ (panel);
        panelAny._codevizReady = false;
        panelAny._codevizReadyResolvers = [];
        panelAny._visualizeAckResolvers = [];

        // CRITICAL: Register message handler BEFORE setting HTML, so we never miss codeviz.ready
        panel.webview.onDidReceiveMessage((msg) => {
            console.log('[CodeViz wrapper] message from webview:', msg);
            if (!msg || !msg.command) return;

            if (msg.command === 'codeviz.ready') {
                panelAny._codevizReady = true;
                panelAny._codevizReadyResolvers.forEach(r => r());
                panelAny._codevizReadyResolvers = [];
                console.log('[CodeViz wrapper] ready received', new Date().toISOString());
            } else if (msg.command === 'codeviz.visualizeAck') {
                panelAny._visualizeAckResolvers.forEach(r => r());
                panelAny._visualizeAckResolvers = [];
                console.log('[CodeViz wrapper] visualize ack received');
            } else if (msg.command === 'codeviz.vizLoadFailed') {
                vscode.window.showErrorMessage('CodeViz: Viz failed to load: ' + String(msg.detail));
            } else if (msg.command === 'codeviz.internalLog') {
                console.log('[CodeViz webview]', msg.text);
            }
        });

        const nonce = getNonce();
        const cssUri = webview.asWebviewUri(vscode.Uri.file(cssPath));
        const mainUri = fs.existsSync(mainLib) ? webview.asWebviewUri(vscode.Uri.file(mainLib)) : webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, 'viz.js')));
        const workerUri = fs.existsSync(workerLib) ? webview.asWebviewUri(vscode.Uri.file(workerLib)) : webview.asWebviewUri(vscode.Uri.file(path.join(mediaDir, 'graphviz.dist.js')));
        const webviewJsUri = webview.asWebviewUri(vscode.Uri.file(webviewJsPath));

        // Decide which local Viz asset exists
        const localVizPath1 = mainLib;
        const localVizPath2 = path.join(mediaDir, 'viz.js');
        const localVizExists = fs.existsSync(localVizPath1) || fs.existsSync(localVizPath2);
        const vizUri = localVizExists
                ? (fs.existsSync(localVizPath1) ? webview.asWebviewUri(vscode.Uri.file(localVizPath1)).toString() : webview.asWebviewUri(vscode.Uri.file(localVizPath2)).toString())
                : 'https://unpkg.com/viz.js@2.1.2/viz.js';

            console.debug('[CodeViz wrapper] computed vizUri =', vizUri);

        // CSP meta tag
        const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource} blob: https:; connect-src ${webview.cspSource} blob: https: http:; worker-src blob: ${webview.cspSource};" />`;

        // Build HTML with minimal loader (no visible overlay, only console logs)
        const html = `<!doctype html>
<html>
  <head>
    ${cspMeta}
    <meta charset="utf-8" />
    <link rel="stylesheet" href="${cssUri}" />
        <script nonce="${nonce}">
            // Provide main and worker URIs to the webview. For the worker, try to fetch
            // its text and create a blob URL so importScripts inside the worker blob
            // can load it reliably (avoids cross-origin/vscode-resource issues).
            (function(){
                window.__vizMain = '${mainUri}';
                const _workerUri = '${workerUri}';
                // Default to the provided URI; we'll replace with a blob URL if fetch succeeds.
                window.__vizWorker = _workerUri;
                try {
                    fetch(_workerUri).then(r => {
                        if (!r.ok) throw new Error('failed to fetch worker');
                        return r.text();
                    }).then(txt => {
                        try {
                            const blob = new Blob([txt], { type: 'application/javascript' });
                            const blobUrl = URL.createObjectURL(blob);
                            window.__vizWorker = blobUrl;
                            console.debug('[CodeViz webview] created blob worker URL');
                        } catch (e) {
                            console.warn('[CodeViz webview] createObjectURL failed, using original worker URI', e);
                        }
                    }).catch(err => {
                        console.warn('[CodeViz webview] fetch worker failed, using original worker URI', err);
                    });
                } catch (e) { console.warn('[CodeViz webview] worker fetch exception', e); }
            })();
        </script>
  </head>
  <body>
    <header>
      <h1 id="func-title">CodeViz</h1>
      <div class="controls">
        <button id="btn-zoom-in">Zoom In</button>
        <button id="btn-zoom-out">Zoom Out</button>
        <button id="btn-reset">Reset</button>
        <div id="meter-badge" class="badge">0</div>
      </div>
    </header>
    <div id="viewport">
      <div id="graph-container"></div>
    </div>

    <!-- Minimal loader: NO visible overlay, only console logs -->
    <script nonce="${nonce}">
(function(){
    const vizLocal = "${vizUri}";
    const mainJs = "${webviewJsUri}";
    const cdn = "https://unpkg.com/viz.js@2.1.2/viz.js";
  
  function insertScript(src){
    return new Promise((resolve,reject)=>{
      try{
        const s=document.createElement('script');
        s.src=src;
        s.async = false;
        s.onload = ()=>{ console.debug('[CodeViz webview] loaded', src); resolve(); };
        s.onerror = (e)=>{ console.error('[CodeViz webview] failed to load', src, e); reject(e); };
        document.head.appendChild(s);
      }catch(err){ reject(err); }
    });
  }
  
  async function loadVizThenApp(){
        console.debug('[CodeViz webview] starting loader');
    try{
            console.debug('[CodeViz webview] loading viz from', vizLocal);
            await insertScript(vizLocal);
            if(!window.Viz) await new Promise(r=>setTimeout(r,200));
            if(!window.Viz) throw new Error('window.Viz undefined');
            console.debug('[CodeViz webview] Viz loaded successfully');
    }catch(errLocal){
            console.warn('[CodeViz webview] local viz failed, trying CDN:', errLocal);
            try{
                                console.debug('[CodeViz webview] loading viz from CDN:', cdn);
                                await insertScript(cdn);
                                if(!window.Viz) await new Promise(r=>setTimeout(r,200));
                                if(!window.Viz) throw new Error('window.Viz undefined from CDN');
                                console.debug('[CodeViz webview] Viz loaded from CDN');
            }catch(errCdn){
                console.error('[CodeViz webview] CDN viz failed:', errCdn);
                // Do NOT call acquireVsCodeApi() from the loader to avoid duplicate API acquisition.
                // Let webview.js handle reporting back to the extension host.
                return;
            }
    }
    try{
            console.debug('[CodeViz webview] injecting webview.js from', mainJs);
      await insertScript(mainJs);
            console.debug('[CodeViz webview] webview.js injected, waiting for ready signal');
        }catch(errApp){
            console.error('[CodeViz webview] failed to load webview.js:', errApp);
            // Do NOT call acquireVsCodeApi() from the loader; webview.js will report initialization issues.
        }
  }
  
  document.addEventListener('DOMContentLoaded', ()=>{ setTimeout(loadVizThenApp, 10); });
})();
    </script>
  </body>
</html>`;

        try {
            panel.webview.html = html;
            console.debug('[CodeViz wrapper] webview HTML set successfully');
        } catch (err) {
            console.error('[CodeViz wrapper] failed to set webview HTML:', err);
            vscode.window.showErrorMessage('CodeViz: Failed to load webview. See console for details.');
            panel.dispose();
            return;
        }
    }


// Try to extract a function source by name from a file text (best-effort)
/**
 * Wait for CodeViz panel to signal codeviz.ready
 * @param {vscode.WebviewPanel} panel
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function waitForWebviewReady(panel, timeoutMs = 4000) {
    return new Promise((resolve, reject) => {
        if (!panel || !panel.webview) return reject(new Error('no panel'));
        const panelAny = /** @type {any} */ (panel);

        // Already ready? Resolve immediately
        if (panelAny._codevizReady) {
            console.log('[CodeViz wrapper] panel already ready');
            return resolve();
        }

        console.log('[CodeViz wrapper] waiting for codeviz.ready (timeout:', timeoutMs, 'ms)');
        let settled = false;

        // Add resolver to queue
        const resolver = () => {
            if (!settled) {
                settled = true;
                clearTimeout(timeout);
                console.log('[CodeViz wrapper] ready resolved from queue');
                resolve();
            }
        };
        panelAny._codevizReadyResolvers.push(resolver);

        // Timeout fallback: resolve anyway to allow message to be sent
        const timeout = setTimeout(() => {
            if (!settled) {
                settled = true;
                console.warn('[CodeViz wrapper] ready timeout (' + timeoutMs + 'ms), proceeding anyway');
                // Remove resolver from queue
                const idx = panelAny._codevizReadyResolvers.indexOf(resolver);
                if (idx >= 0) panelAny._codevizReadyResolvers.splice(idx, 1);
                resolve(); // Resolve, not reject — allow message to be sent
            }
        }, timeoutMs);
    });
}

// Try to extract a function source by name from a file text (best-effort)
function extractFunctionSource(text, functionName, cursorOffset) {
    if (!text || !functionName) return null;
    const esc = (s) => s.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&');

    // 1) function declaration: function <name>(...) { ... }
    let re = new RegExp('function\\s+' + esc(functionName) + '\\s*\\([^)]*\\)\\s*{', 'g');
    let m;
    while ((m = re.exec(text))) {
        const braceStart = text.indexOf('{', m.index + m[0].length - 1);
        if (braceStart >= 0) {
            const extracted = extractBlock(text, m.index, braceStart);
            if (extracted) return extracted;
        }
    }

    // 2) const/let/var name = (...) => { ... } or name = function(...) { ... }
    re = new RegExp('(?:const|let|var)\\s+' + esc(functionName) + '\\s*=\\s*(?:async\\s*)?(?:function\\s*)?\\([^)]*\\)\\s*=>\\s*{', 'g');
    while ((m = re.exec(text))) {
        const braceStart = text.indexOf('{', m.index + m[0].length - 1);
        if (braceStart >= 0) {
            const extracted = extractBlock(text, m.index, braceStart);
            if (extracted) return extracted;
        }
    }

    // 3) fallback: try to find nearest 'function' token before the cursor
    const before = text.slice(0, cursorOffset || 0);
    const lastFunc = before.lastIndexOf('function');
    if (lastFunc !== -1) {
        const braceStart = text.indexOf('{', lastFunc);
        if (braceStart >= 0) {
            const extracted = extractBlock(text, lastFunc, braceStart);
            if (extracted) return extracted;
        }
    }

    return null;
}

function extractBlock(text, declStartIndex, braceStartIndex) {
    let i = braceStartIndex;
    let depth = 0;
    const len = text.length;
    for (; i < len; i++) {
        const ch = text[i];
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) {
                // include trailing brace
                return text.slice(declStartIndex, i + 1);
            }
        }
    }
    return null;
}

// Analyze code text and try to find a function at cursorOffset (or first function)
function analyzeFunctionAtCursor(text, cursorOffset) {
    // If cursorOffset points into the whole-file and parsing fails, try to parse as module
    const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: false, ranges: true });

    let targetNode = /** @type {any} */ (null);
    let targetName = 'selected';

    function find(node) {
        if (!node) return;
        const t = node.type;
        if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(t)) {
            if (cursorOffset === 0 || (node.start <= cursorOffset && node.end >= cursorOffset)) {
                targetNode = node;
                if (node.id && node.id.name) targetName = node.id.name;
                else if (node.type === 'ArrowFunctionExpression') targetName = 'arrow';
                return;
            }
        }
        for (const k in node) {
            if (!node[k] || typeof node[k] !== 'object') continue;
            if (Array.isArray(node[k])) node[k].forEach(find);
            else find(node[k]);
            if (targetNode) return;
        }
    }
    find(ast);
    if (!targetNode) throw new Error('No function found to analyze');

    // Complexity and DOT generation (simple summary similar to CodeViz)
    let complexity = 1;
    function walk(n) {
        if (!n) return;
        if (['IfStatement','ForStatement','WhileStatement','DoWhileStatement','SwitchCase','CatchClause'].includes(n.type)) complexity++;
        if (n.type === 'LogicalExpression' || n.type === 'ConditionalExpression') complexity++;
        for (const k in n) {
            if (!n[k] || typeof n[k] !== 'object') continue;
            if (Array.isArray(n[k])) n[k].forEach(walk);
            else walk(n[k]);
        }
    }
    if (targetNode.body) walk(targetNode.body);

    // Build DOT (simple linearization)
    const lines = [];
    lines.push('digraph G {');
    lines.push('  rankdir=TB; splines=polyline;');
    lines.push('  node [shape=box, style=filled, fillcolor="#f5f5f5"];');

    let idCounter = 0;

    let stmts = [];
    if (targetNode.body) {
        if (targetNode.body.type === 'BlockStatement' && Array.isArray(targetNode.body.body)) stmts = targetNode.body.body;
        else stmts = [targetNode.body];
    }
    let prev = 'start';
    lines.push(`  start [label="${targetName}", fillcolor="#2e7d32", fontcolor="white"];`);
    for (const stmt of stmts) {
        const id = `n${idCounter++}`;
        const txt = text.substring(stmt.start, Math.min(stmt.end, stmt.start + 120)).split('\n')[0].replace(/"/g, '\\"');
        lines.push(`  ${id} [label="${txt}"];`);
        lines.push(`  ${prev} -> ${id};`);
        prev = id;
    }
    lines.push(`  ${prev} -> end;`);
    lines.push(`  end [label="End", fillcolor="#c62828", fontcolor="white"];`);
    lines.push('}');

    return { dot: lines.join('\n'), complexity, funcName: targetName };
}

function activate(context) {
    // Check if roadmap server is running on startup
    checkRoadmapServerHealth();

    // Register ez-coder chat view
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            "ez-coder.chatView",
            new EZCoderProvider(context)
        )
    );

    // Register open roadmap command
    context.subscriptions.push(
        vscode.commands.registerCommand("unified.openRoadmap", () => {
            openRoadmapGenerator(context);
        })
    );

    // Register CodeViz wrapper command
    context.subscriptions.push(
        vscode.commands.registerCommand("unified.openCodeViz", () => {
            try {
                openCodeVizPanel(context);
            } catch (e) {
                console.error('[CodeViz] Failed to open panel', e);
                vscode.window.showErrorMessage('Failed to open CodeViz panel: ' + e.message);
            }
        })
    );

    // Register Visualize command: visualize function under cursor or selected code
    context.subscriptions.push(
        vscode.commands.registerCommand('unified.visualize', async () => {
            const editor = vscode.window.activeTextEditor;
            if (!editor) {
                vscode.window.showInformationMessage('Open a JavaScript file and place cursor on the function or select code to visualize.');
                return;
            }

            const doc = editor.document;
            const lang = doc.languageId;
            if (!['javascript','javascriptreact','typescript','typescriptreact'].includes(lang)) {
                vscode.window.showInformationMessage('Open a JavaScript file and place cursor on the function or select code to visualize.');
                return;
            }

            let codeSnippet = null;
            let functionName = null;
            const selection = editor.selection;

            if (!selection.isEmpty) {
                codeSnippet = doc.getText(selection);
            } else {
                const pos = selection.active;
                const wordRange = doc.getWordRangeAtPosition(pos);
                if (wordRange) functionName = doc.getText(wordRange);

                const fullText = doc.getText();
                if (functionName) {
                    try {
                        const extracted = extractFunctionSource(fullText, functionName, doc.offsetAt(pos));
                        if (extracted) codeSnippet = extracted;
                    } catch (e) {
                        console.error('[Visualize] extractFunctionSource error', e);
                    }
                }
                if (!codeSnippet) codeSnippet = fullText; // fallback
            }

            // Ensure CodeViz panel is open
            if (!globalCodeVizPanel) openCodeVizPanel(context);
            const panel = globalCodeVizPanel;
            if (!panel) {
                vscode.window.showErrorMessage('Failed to open CodeViz panel.');
                return;
            }

            // Wait for codeviz.ready signal before posting
            try {
                console.log('[Visualize] waiting for codeviz.ready before posting visualization');
                await waitForWebviewReady(panel, 4000);
            } catch (e) {
                console.warn('[Visualize] ready wait error, proceeding anyway:', e);
            }

            // Post visualization message
            console.log('[Visualize] posting visualization request');
            try {
                // Try to analyze and generate DOT for the selected code or function under cursor
                let analysis = null;
                try {
                    const textToAnalyze = codeSnippet || doc.getText();
                    const cursorOffset = selection.isEmpty ? doc.offsetAt(selection.active) : 0;
                    analysis = analyzeFunctionAtCursor(textToAnalyze, cursorOffset);
                } catch (e) {
                    console.debug('[Visualize] analysis failed, falling back to simple node', e);
                }
                
                if (analysis && analysis.dot) {
                    panel.webview.postMessage({
                        command: 'renderGraph',
                        dot: analysis.dot,
                        complexity: analysis.complexity || 1,
                        funcName: analysis.funcName || (functionName || 'Selected')
                    });
                } else {
                    // Fallback: render a single node containing the code snippet or function name
                    const safeLabel = (functionName || 'Selected').replace(/"/g, '\\"');
                    const dot = `digraph G { node [shape=box]; "${safeLabel}" [label="${safeLabel}"]; }`;
                    panel.webview.postMessage({
                        command: 'renderGraph',
                        dot,
                        complexity: 1,
                        funcName: (functionName || 'Selected')
                    });
                }
                
                vscode.window.showInformationMessage('Sent visualization for ' + (functionName || 'selected code'));
            } catch (e) {
                console.error('[Visualize] Failed to post message to CodeViz webview', e);
                vscode.window.showErrorMessage('Failed to send visualize request: ' + e.message);
            }
        })
    );


    console.log("EZCoder Unified Extension activated!");
}

function deactivate() {}

module.exports = { activate, deactivate };
