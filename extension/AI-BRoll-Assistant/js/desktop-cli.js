// Shared by the CEP launcher and a Helper that survives a Store update.
(function () {
    "use strict";
    var packaged = /^[a-z]:[\\/](?:[^\\/\r\n]+[\\/])*WindowsApps[\\/]OpenAI\.Codex_\d+\.\d+\.\d+\.\d+_(?:x64|arm64)__2p2nqsd0c76g0[\\/]app[\\/]resources[\\/]codex\.exe$/i;
    var query = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
        "(Get-AppxPackage -Name OpenAI.Codex | Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | " +
        "Sort-Object Version -Descending | Select-Object -First 1).InstallLocation";
    function isDesktop(file) { return typeof file === "string" && packaged.test(file); }
    async function resolve(modules, file) {
        if (!isDesktop(file) || modules.fs.existsSync(file)) return file;
        var system = modules.process.env.SystemRoot || modules.process.env.WINDIR;
        if (!system || !modules.path.isAbsolute(system)) return file;
        var ps = modules.path.join(system,"System32","WindowsPowerShell","v1.0","powershell.exe");
        var folder = await new Promise(function (done) {
            modules.childProcess.execFile(ps, ["-NoProfile","-NonInteractive","-Command",query],
                {windowsHide:true, timeout:5000, shell:false, encoding:"utf8", maxBuffer:65536},
                function (error, stdout) { done(error ? "" : stdout.trim()); });
        }).catch(function () { return ""; });
        if (!folder || /[\r\n]/.test(folder)) return file;
        var next = modules.path.join(folder,"app","resources","codex.exe");
        return isDesktop(next) && modules.fs.existsSync(next) ? next : file;
    }
    var api = {isDesktop:isDesktop, resolve:resolve};
    if (typeof window !== "undefined") window.AIBrollDesktopCli = api;
    else if (typeof module !== "undefined") module.exports = api;
}());
