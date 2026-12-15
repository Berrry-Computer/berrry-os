# One app as its own iOS app (docs/standalone-apps.md): a copy of
# hosts/ios/project.yml with only the app target, cut down to what a single
# app ships. scripts/build-app.sh runs it; the shared project.yml is never
# edited for one app.
#
#   ruby tools/ios/standalone-project.rb hosts/ios/project.yml OUT.yml PARAMS.json
#
# PARAMS.json (written by tools/export/app-manifest.mjs ios-params):
#   productName, displayName, bundleId, version, widgets, fonts, legal, assets,
#   appJson, infoPlist (absolute paths), claudeHost, curlNative, usage
#   ({NSxxxUsageDescription: text}), orientations
#
# The copy lives in build/apps/<id>/ios/, so every path the spec gives
# relative to hosts/ios (sources, frameworks, $(SRCROOT) in settings and
# scripts) is made absolute first.
require 'yaml'
require 'json'

src, out, params_path = ARGV
abort "usage: #{$0} project.yml out.yml params.json" unless src && out && params_path
spec = YAML.load_file(src)
p = JSON.parse(File.read(params_path))
HOSTS_IOS = File.expand_path(File.dirname(src))

def absolutize(v)
  case v
  when Hash then v.each_with_object({}) { |(k, x), h| h[k] = absolutize(x) }
  when Array then v.map { |x| absolutize(x) }
  when String then v.gsub('$(SRCROOT)', HOSTS_IOS).gsub('$SRCROOT', HOSTS_IOS)
  else v
  end
end
spec = absolutize(spec)
abs = ->(path) { path.start_with?('/') ? path : File.expand_path(path, HOSTS_IOS) }
spec['targets'].each_value do |t|
  t['sources'] = (t['sources'] || []).map { |s| s.is_a?(Hash) ? s.merge('path' => abs.(s['path'])) : abs.(s) }
  (t['dependencies'] || []).each { |d| d['framework'] = abs.(d['framework']) if d['framework'] }
end
REPO = File.expand_path('../..', HOSTS_IOS)
# Back to the spelling project.yml uses, for matching below.
REL = lambda do |path|
  if path.start_with?(HOSTS_IOS + '/') then path.sub(HOSTS_IOS + '/', '')
  elsif path.start_with?(REPO + '/') then '../../' + path.sub(REPO + '/', '')
  else path
  end
end

spec['name'] = p['productName']

# Project-wide: bundle id, and the Claude host compiled out unless asked.
base = spec['settings']['base']
base['PRODUCT_BUNDLE_IDENTIFIER'] = p['bundleId']
base['BERRRY_CURL_NATIVE'] = p['curlNative'] ? '1' : '0'
base['BERRRY_LINUXKIT'] = '0'
claude = "BERRRY_CLAUDE_HOST=#{p['claudeHost'] ? 1 : 0}"
[base['GCC_PREPROCESSOR_DEFINITIONS'], spec['settings']['configs']['Debug']['GCC_PREPROCESSOR_DEFINITIONS']].each do |defs|
  defs.map! { |d| d.to_s.start_with?('BERRRY_CLAUDE_HOST=') ? claude : d }
end

app = spec['targets']['Berrry']
spec['targets'] = { 'Berrry' => app }
app['settings']['base']['PRODUCT_NAME'] = p['productName']

# Sources: the app's staged widgets, fonts, asset catalog and berrry-app.json
# replace the OS tree; the command, WASI and Claude host payloads go.
DROP = %w[../../build/ios-resources/claude-host ../../build/ios-resources/commands ../../build/ios-resources/wasi-bin]
app['sources'] = app['sources'].each_with_object([]) do |s, acc|
  path = REL.(s.is_a?(Hash) ? s['path'] : s)
  next if DROP.include?(path)
  case path
  when 'Assets.xcassets' then acc << (s.is_a?(Hash) ? s.merge('path' => p['assets']) : p['assets'])
  when '../../build/ios-resources/widgets' then acc << s.merge('path' => p['widgets'])
  when '../../build/ios-resources/fonts' then acc << s.merge('path' => p['fonts'])
  when '../../build/ios-resources/legal' then acc << s.merge('path' => p['legal'])
  else acc << s
  end
end
app['sources'] << { 'path' => p['appJson'], 'buildPhase' => 'resources' }

# Frameworks: ios_system stays (the app links it: terminal code compiles in
# but is never reached); the embedded command tools and the share extension go.
app['dependencies'] = app['dependencies'].select do |d|
  next true if d['sdk']
  next false if d['target']
  d['framework'].to_s.end_with?('/ios_system.framework')
end

# No app group, no share extension.
app.delete('entitlements')
app.delete('attributes')

props = app['info']['properties']
keep = %w[UILaunchScreen UIRequiresFullScreen CADisableMinimumFrameDurationOnPhone
          UISupportedInterfaceOrientations UISupportedInterfaceOrientations~ipad
          UIFileSharingEnabled NSAppTransportSecurity]
props.select! { |k, _| keep.include?(k) }
props['CFBundleDisplayName'] = p['displayName']
props['CFBundleShortVersionString'] = p['version']
props['CFBundleVersion'] = '$(CURRENT_PROJECT_VERSION)'
# Launch screen: the background colour only (the berry logo is the OS's).
props['UILaunchScreen'] = { 'UIColorName' => 'LaunchBackground' }
props['ITSAppUsesNonExemptEncryption'] = false
if p['orientations']
  props['UISupportedInterfaceOrientations'] = p['orientations']
  props['UISupportedInterfaceOrientations~ipad'] = p['orientations']
end
(p['usage'] || {}).each { |k, v| props[k] = v }
app['info']['path'] = p['infoPlist']

spec['schemes'] = { p['productName'] => { 'build' => { 'targets' => { 'Berrry' => 'all' } } } }

File.write(out, YAML.dump(spec))
