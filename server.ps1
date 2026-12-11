$port = 8080
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$port/")
$listener.Start()
Write-Host "Server running at http://localhost:$port/"

$root = [System.IO.Path]::GetFullPath($PSScriptRoot)
if (-not $root.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {
    $root = $root + [System.IO.Path]::DirectorySeparatorChar
}

while ($listener.IsListening) {
    try {
        $context = $listener.GetContext()
        $request = $context.Request
        $response = $context.Response

        $rawPath = [System.Uri]::UnescapeDataString($request.Url.LocalPath).TrimStart('/', '\')
        if ([string]::IsNullOrEmpty($rawPath) -or $rawPath -eq '/') {
            $rawPath = "index.html"
        }

        $safeRelPath = $rawPath -replace '/', [System.IO.Path]::DirectorySeparatorChar
        $filePath = [System.IO.Path]::GetFullPath((Join-Path $root $safeRelPath))

        # Block path traversal outside $root and block hidden/sensitive files (.git, firebase-config, ps1)
        $isInsideRoot = $filePath.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
        $isBlockedFile = ($safeRelPath -match '(^|[\\/])\.') -or ($safeRelPath -match '\.ps1$') -or ($safeRelPath -match '\.rules$')

        if ($isInsideRoot -and -not $isBlockedFile -and (Test-Path $filePath -PathType Leaf)) {
            $bytes = [System.IO.File]::ReadAllBytes($filePath)
            $ext = [System.IO.Path]::GetExtension($filePath).ToLower()
            $mime = "text/plain"
            switch ($ext) {
                ".html" { $mime = "text/html; charset=utf-8" }
                ".css"  { $mime = "text/css; charset=utf-8" }
                ".js"   { $mime = "application/javascript; charset=utf-8" }
                ".json" { $mime = "application/json; charset=utf-8" }
                ".png"  { $mime = "image/png" }
                ".jpg"  { $mime = "image/jpeg" }
                ".jpeg" { $mime = "image/jpeg" }
                ".svg"  { $mime = "image/svg+xml" }
            }
            $response.Headers.Add("X-Content-Type-Options", "nosniff")
            $response.Headers.Add("Referrer-Policy", "strict-origin-when-cross-origin")
            $response.ContentType = $mime
            $response.ContentLength64 = $bytes.Length
            $response.OutputStream.Write($bytes, 0, $bytes.Length)
        } else {
            $response.StatusCode = if (-not $isInsideRoot -or $isBlockedFile) { 403 } else { 404 }
            $msg = if ($response.StatusCode -eq 403) { "Forbidden" } else { "File Not Found" }
            $notFound = [System.Text.Encoding]::UTF8.GetBytes($msg)
            $response.OutputStream.Write($notFound, 0, $notFound.Length)
        }
        $response.OutputStream.Close()
    } catch {
        # continue
    }
}
