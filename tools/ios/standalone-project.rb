# One app as its own iOS app (docs/standalone-apps.md): a copy of
# hosts/ios/project.yml with only the app target, cut down to what a single
# app ships. scripts/build-app.sh runs it; the shared project.yml is never
# edited for one app.
#
#   ruby tools/ios/standalone-project.rb hosts/ios/project.yml OUT.yml PARAMS.json
#
# PARAMS.json (written by tools/export/app-manifest.mjs ios-params):
#   productName, displayName, bundleId, version, widgets, fonts, legal, assets,
#   appJson, infoPlist (absolute paths), claudeHost, curlNative, terminal, usage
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
terminal = p['terminal'] ? true : false
claude = "BERRRY_CLAUDE_HOST=#{p['claudeHost'] && terminal ? 1 : 0}"
[base['GCC_PREPROCESSOR_DEFINITIONS'], spec['settings']['configs']['Debug']['GCC_PREPROCESSOR_DEFINITIONS']].each do |defs|
  defs.map! { |d| d.to_s.start_with?('BERRRY_CLAUDE_HOST=') ? claude : d }
  # env.objc (hosts/ios/ObjcBridge.h) is the DIY OS build's alone.
  defs.map! { |d| d.to_s.start_with?('BERRRY_OBJC_BRIDGE=') ? 'BERRRY_OBJC_BRIDGE=0' : d }
  # Runtime.h: no terminal, no PTY, no commands (default 1 when unset).
  defs << 'BERRRY_TERMINAL=0' unless terminal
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

# Without the terminal (features.terminal false, BERRRY_TERMINAL=0): the
# terminal sessions, every command, the runner behind `vibe-testbed`
# (hosts/kindle/kindle.c: fork/exec), the Claude host and engine/claude_host
# (posix_spawn) and the vfs core the tools resolve with dlsym are not compiled
# at all, so the binary imports no fork/exec/spawn/dlsym and names no
# /bin/sh. VirtualPaths.m stays with real paths only; AgentSettings.m stays
# (Keychain only; NativeServices.m's Settings sheet uses it).
unless terminal
  no_term = lambda do |path|
    base_name = File.basename(path)
    base_name.start_with?('Command') || %w[TerminalSession.h TerminalSession.m ThreadDirectory.h].include?(base_name) ||
      path.start_with?('ClaudeHost/') || path == '../../hosts/kindle/kindle.c' ||
      path.start_with?('../../tools/ios/vfs/')
  end
  app['sources'] = app['sources'].each_with_object([]) do |s, acc|
    path = REL.(s.is_a?(Hash) ? s['path'] : s)
    next if no_term.(path)
    if path == '../../engine' && s.is_a?(Hash)
      s = s.merge('excludes' => (s['excludes'] || []) + ['claude_host/**'])
    end
    acc << s
  end
end

# Frameworks: the embedded command tools and the share extension go;
# ios_system stays only with the terminal (its jobs run the commands).
app['dependencies'] = app['dependencies'].select do |d|
  next true if d['sdk']
  next false if d['target']
  terminal && d['framework'].to_s.end_with?('/ios_system.framework')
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
