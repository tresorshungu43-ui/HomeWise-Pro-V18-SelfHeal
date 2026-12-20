param(
    [Parameter(Mandatory = $true)]
    [string]$OwnerEmail,
    [Parameter(Mandatory = $true)]
    [string]$AuthDomainPrefix,
    [string]$StackName = 'homewise-secure-console',
    [string]$Region = 'eu-west-1',
    [string]$LocalDevOrigin = 'http://localhost:8765'
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location $repoRoot

if (-not (Get-Command sam -ErrorAction SilentlyContinue)) {
    throw 'AWS SAM CLI is required. Install it before running this deployment script.'
}
if (-not (Get-Command aws -ErrorAction SilentlyContinue)) {
    throw 'AWS CLI is required. Configure a local AWS profile; do not put credentials in this repository.'
}

sam validate --template-file infra/aws/template.yaml
if ($LASTEXITCODE -ne 0) { throw 'SAM template validation failed.' }

sam build --template-file infra/aws/template.yaml
if ($LASTEXITCODE -ne 0) { throw 'SAM build failed.' }

sam deploy `
    --template-file .aws-sam\build\template.yaml `
    --stack-name $StackName `
    --region $Region `
    --capabilities CAPABILITY_IAM `
    --resolve-s3 `
    --parameter-overrides "OwnerEmail=$OwnerEmail" "AuthDomainPrefix=$AuthDomainPrefix" "LocalDevOrigin=$LocalDevOrigin"
if ($LASTEXITCODE -ne 0) { throw 'AWS deployment failed.' }

$stackResult = aws cloudformation describe-stacks --stack-name $StackName --region $Region --output json
if ($LASTEXITCODE -ne 0) { throw 'Could not read the deployed stack outputs.' }
$stack = $stackResult | ConvertFrom-Json
$outputs = @{}
foreach ($output in $stack.Stacks[0].Outputs) {
    $outputs[$output.OutputKey] = $output.OutputValue
}

$runtimeConfig = @{
    apiBaseUrl = $outputs.ApiUrl
    owner = @{
        clientId = $outputs.OwnerUserPoolClientId
        hostedUiBaseUrl = $outputs.OwnerHostedUiBaseUrl
    }
    student = @{
        clientId = $outputs.StudentUserPoolClientId
        hostedUiBaseUrl = $outputs.StudentHostedUiBaseUrl
    }
} | ConvertTo-Json -Depth 4

$runtimePath = Join-Path $repoRoot 'runtime-config.json'
[System.IO.File]::WriteAllText($runtimePath, $runtimeConfig, [System.Text.UTF8Encoding]::new($false))

$bucket = $outputs.SiteBucketName
$rootFiles = @('index.html', 'command-center.html', 'manifest.webmanifest', 'sw.js', 'runtime-config.json')
foreach ($relativePath in $rootFiles) {
    aws s3 cp $relativePath "s3://$bucket/$relativePath" --region $Region
    if ($LASTEXITCODE -ne 0) { throw "Failed to upload $relativePath." }
}

aws s3 sync assets "s3://$bucket/assets" --delete --region $Region
if ($LASTEXITCODE -ne 0) { throw 'Failed to upload static assets.' }

aws cloudfront create-invalidation --distribution-id $outputs.DistributionId --paths '/*' | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'CloudFront cache invalidation failed.' }

Write-Output "Site: $($outputs.SiteUrl)"
Write-Output "Owner user pool: $($outputs.OwnerUserPoolId)"
Write-Output "Owner email allowlist: $($outputs.OwnerEmail)"
Write-Output 'Create the owner in Cognito using the AWS Console; self-registration is disabled for owners.'
Write-Output 'No AWS credentials or app data were written into the source code.'
