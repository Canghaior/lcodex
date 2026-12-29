# Local-only synthetic benchmark. The image is data on stdin, never a path.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$engineType = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
$languageType = [Windows.Globalization.Language, Windows.Foundation, ContentType=WindowsRuntime]
$decoderType = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]
$bitmapType = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType=WindowsRuntime]
$resultType = [Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.IsGenericMethod -and $_.GetGenericArguments().Count -eq 1
} | Select-Object -First 1
function Wait-ControlOperation($Operation,[Type]$Result) {
    $task = $asTask.MakeGenericMethod($Result).Invoke($null,@($Operation))
    return $task.GetAwaiter().GetResult()
}
$source = [Console]::In.ReadToEnd()
if ($source.Length -gt 1048576) { throw 'OCR_SIZE' }
$engine = $engineType::TryCreateFromLanguage($languageType::new('en-US'))
if (!$engine) { throw 'OCR_LANGUAGE' }
$memory = [IO.MemoryStream]::new([Convert]::FromBase64String($source))
$stream = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($memory)
try {
    $decoder = Wait-ControlOperation ($decoderType::CreateAsync($stream)) $decoderType
    $bitmap = Wait-ControlOperation ($decoder.GetSoftwareBitmapAsync()) $bitmapType
    try {
        $result = Wait-ControlOperation ($engine.RecognizeAsync($bitmap)) $resultType
        $result.Lines | ForEach-Object { $_.Words } | Sort-Object { $_.BoundingRect.X } |
            ForEach-Object { $_.Text }
    } finally { $bitmap.Dispose() }
} finally { $stream.Dispose(); $memory.Dispose() }
