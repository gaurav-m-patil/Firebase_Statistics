param(
  [int]$Port = 8095
)

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Output "Firebase Statistics Server listening on http://localhost:$Port/"

$root = $PSScriptRoot
$workspaceParent = Split-Path $root -Parent

function Get-DiscoveredEcosystemJson {
  $projects = @()
  $skipFolderSet = @("Firebase_Statistics", "Backup", "Browserception", "PDF_Editor", "Youtube")
  if (Test-Path $workspaceParent) {
    $dirs = Get-ChildItem -Path $workspaceParent -Directory -ErrorAction SilentlyContinue | Where-Object { $skipFolderSet -notcontains $_.Name }
    foreach ($d in $dirs) {
      # Scan JS/TS/JSX/TSX/PY/HTML/firestore.rules up to Depth 4 (skipping vendor/node_modules/dist/build)
      $files = Get-ChildItem -Path $d.FullName -Include *firebase*.js,*firebase*.ts,*config*.js,*config*.ts,*constant*.js,*constant*.ts,db.js,db.ts,app.js,app.ts,firestore.rules -Recurse -Depth 4 -ErrorAction SilentlyContinue | Where-Object {
        $_.FullName -notmatch '\\\.git\\|\\node_modules\\|\\vendor\\|\\dist\\|\\build\\|jeffallan-claude-skills-repo|bundle\.js|\.test\.'
      }
      $combined = ""
      foreach ($f in $files) {
        try {
          if ($f.Length -le 300000) {
            $combined += "`n" + [System.IO.File]::ReadAllText($f.FullName)
          }
        } catch {}
      }
      if (-not $combined) { continue }

      $projMatch = [regex]::Match($combined, 'projectId\s*:\s*[^"''`\r\n]*["'']([a-z0-9-]+)["'']')
      if (-not $projMatch.Success) {
        $projMatch = [regex]::Match($combined, 'FIREBASE_PROJECT\s*=\s*["'']([a-z0-9-]+)["'']')
      }
      $projId = if ($projMatch.Success) { $projMatch.Groups[1].Value } else { $null }

      $colSet = New-Object System.Collections.Generic.HashSet[string]
      foreach ($gm in [regex]::Matches($combined, '\bGP_[A-Z0-9]+_[A-Za-z0-9_]+\b')) {
        if ($gm.Value -ne "GP_DTJ_signal_registry") { [void]$colSet.Add($gm.Value) }
      }
      foreach ($cm in [regex]::Matches($combined, '(?:COLLECTION_NAME|FIRESTORE_COLLECTION|FIRESTORE_COL_[A-Z0-9_]+)\s*=\s*["'']([A-Za-z0-9_-]+)["'']')) {
        if ($cm.Groups[1].Value -and -not $cm.Groups[1].Value.StartsWith("YOUR_")) {
          [void]$colSet.Add($cm.Groups[1].Value)
        }
      }
      foreach ($rm in [regex]::Matches($combined, 'match\s+\/([A-Za-z0-9_-]+)\/\{[^}]+\}')) {
        $rc = $rm.Groups[1].Value
        if ($rc -and $rc -ne "databases" -and $rc -ne "documents") {
          [void]$colSet.Add($rc)
        }
      }

      $cols = @($colSet)
      if (-not $projId -and $cols.Count -eq 0) { continue }

      $appMatch = [regex]::Match($combined, 'APP_NAME\s*:\s*["'']([^"'']+)["'']')
      if (-not $appMatch.Success) {
        $appMatch = [regex]::Match($combined, 'tripName\s*:\s*["'']([^"'']+)["'']')
      }
      $appName = if ($appMatch.Success) { $appMatch.Groups[1].Value } else { $d.Name }
      $hasOnSnapshot = [regex]::IsMatch($combined, '\.onSnapshot\s*\(|onSnapshot\s*\(')

      $projects += [PSCustomObject]@{
        folder = $d.Name
        appName = $appName
        projectId = $projId
        collections = $cols
        hasOnSnapshot = $hasOnSnapshot
      }
    }
  }
  return ([PSCustomObject]@{
    discoveredAt = [DateTime]::UtcNow.ToString("o")
    workspaceRoot = $workspaceParent
    projects = $projects
  } | ConvertTo-Json -Depth 5)
}

while ($listener.IsListening) {
  $context = $listener.GetContext()
  $request = $context.Request
  $response = $context.Response

  $path = $request.Url.LocalPath
  if ($path -eq "/api/discover-ecosystem") {
    $json = Get-DiscoveredEcosystemJson
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $response.ContentType = "application/json; charset=utf-8"
    $response.Headers.Add("Cache-Control", "no-store")
    $response.ContentLength64 = $bytes.Length
    $response.OutputStream.Write($bytes, 0, $bytes.Length)
    $response.OutputStream.Close()
    continue
  }

  if ($path -eq "/" -or $path -eq "") { $path = "/index.html" }

  $safeRel = $path.TrimStart('/').Replace('/', '\')
  $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $safeRel))

  if ($filePath.StartsWith($root) -and (Test-Path $filePath -PathType Leaf)) {
    $bytes = [System.IO.File]::ReadAllBytes($filePath)
    if ($filePath.EndsWith(".html")) { $response.ContentType = "text/html; charset=utf-8" }
    elseif ($filePath.EndsWith(".js")) { $response.ContentType = "application/javascript; charset=utf-8" }
    elseif ($filePath.EndsWith(".css")) { $response.ContentType = "text/css; charset=utf-8" }
    elseif ($filePath.EndsWith(".json")) { $response.ContentType = "application/json; charset=utf-8" }
    elseif ($filePath.EndsWith(".svg")) { $response.ContentType = "image/svg+xml" }
    else { $response.ContentType = "application/octet-stream" }

    $response.ContentLength64 = $bytes.Length
    $response.OutputStream.Write($bytes, 0, $bytes.Length)
  } else {
    $response.StatusCode = 404
  }
  $response.OutputStream.Close()
}
