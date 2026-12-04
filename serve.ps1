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
  if (Test-Path $workspaceParent) {
    $dirs = Get-ChildItem -Path $workspaceParent -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne "Firebase_Statistics" }
    foreach ($d in $dirs) {
      $files = Get-ChildItem -Path $d.FullName -Include *config*.js,*config*.ts,db.js,db.ts,app.js -Recurse -Depth 2 -ErrorAction SilentlyContinue | Where-Object {
        $_.FullName -notmatch '\\\.git\\|\\node_modules\\|\\vendor\\|bundle\.js'
      }
      $combined = ""
      foreach ($f in $files) {
        try {
          $combined += "`n" + [System.IO.File]::ReadAllText($f.FullName)
        } catch {}
      }
      if (-not $combined) { continue }

      $projMatch = [regex]::Match($combined, 'projectId\s*:\s*["'']([^"'']+)["'']')
      $projId = if ($projMatch.Success) { $projMatch.Groups[1].Value } else { $null }
      $gpMatches = [regex]::Matches($combined, '\bGP_[A-Z0-9]+_[A-Za-z0-9_]+\b')
      $cols = @($gpMatches | ForEach-Object { $_.Value } | Where-Object { $_ -ne "GP_DTJ_signal_registry" } | Select-Object -Unique)
      if (-not $projId -and $cols.Count -eq 0) { continue }

      $appMatch = [regex]::Match($combined, 'APP_NAME\s*:\s*["'']([^"'']+)["'']')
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
