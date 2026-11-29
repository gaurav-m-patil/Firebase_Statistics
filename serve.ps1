param(
  [int]$Port = 8095
)

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://127.0.0.1:$Port/")
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()
Write-Output "Firebase Statistics Server listening on http://localhost:$Port/"

$root = $PSScriptRoot

while ($listener.IsListening) {
  $context = $listener.GetContext()
  $request = $context.Request
  $response = $context.Response

  $path = $request.Url.LocalPath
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
