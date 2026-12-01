param([Parameter(Mandatory=$true)][string]$InputPath)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType=WindowsRuntime]
$null = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

$asTaskMethods = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1
}
$asOperation = $asTaskMethods | Where-Object { $_.IsGenericMethod -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' }
$asAction = $asTaskMethods | Where-Object { $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' }
function Wait-Operation($Operation, [Type]$ResultType) {
    $task = $asOperation.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    $task.GetAwaiter().GetResult()
}

$languages = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$language = $languages | Where-Object LanguageTag -like 'zh-*' | Select-Object -First 1
if (!$language) { $language = $languages | Select-Object -First 1 }
if (!$language) { @{ text=''; reason='language' } | ConvertTo-Json -Compress; exit }
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
if (!$engine) { @{ text=''; reason='language' } | ConvertTo-Json -Compress; exit }
function Read-SampledPages($pdf, $engine) {
  $snippets = [System.Collections.Generic.List[string]]::new()
  for ($i = 0; $i -lt [Math]::Min(3, $pdf.PageCount); $i++) {
    $page = $pdf.GetPage([uint32]$i)
    $stream = [Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
    $bitmap = $null
    try {
        $limit = [Math]::Min(1500, [Windows.Media.Ocr.OcrEngine]::MaxImageDimension)
        $scale = $limit / [Math]::Max($page.Size.Width, $page.Size.Height)
        $options = [Windows.Data.Pdf.PdfPageRenderOptions]::new()
        $options.DestinationWidth = [uint32][Math]::Max(1, [Math]::Round($page.Size.Width * $scale))
        $options.DestinationHeight = [uint32][Math]::Max(1, [Math]::Round($page.Size.Height * $scale))
        $render = $asAction.Invoke($null, @($page.RenderToStreamAsync($stream, $options)))
        $null = $render.GetAwaiter().GetResult()
        $stream.Seek(0)
        $decoder = Wait-Operation ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
        $bitmap = Wait-Operation ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
        $result = Wait-Operation ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        if ($result.Text) {
            $text = $result.Text
            $snippets.Add($text.Substring(0, [Math]::Min(400, $text.Length)))
        }
        if (($snippets -join ' ').Length -ge 400) { break }
    } finally {
        if ($bitmap) { $bitmap.Dispose() }
        $stream.Dispose()
        $page.Dispose()
    }
  }
  $snippets -join ' '
}

$source = [IO.File]::Open($InputPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
try {
    if ($source.Length -gt 64MB) { @{ text=''; reason='size' } | ConvertTo-Json -Compress; exit }
    $inputStream = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($source)
    try {
        $pdf = Wait-Operation ([Windows.Data.Pdf.PdfDocument]::LoadFromStreamAsync($inputStream)) ([Windows.Data.Pdf.PdfDocument])
        @{ text=(Read-SampledPages $pdf $engine); reason='sampled' } | ConvertTo-Json -Compress
    } finally {
        $inputStream.Dispose()
    }
} finally {
    $source.Dispose()
}
