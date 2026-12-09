require 'digest'
require 'yaml'

SIGNING_POD = 'ShudengDevelopmentSigning'.freeze
SIGNING_SOURCE = '../modules/shudeng-development-signing/ios'.freeze

def read_lock(path)
  YAML.safe_load_file(path, permitted_classes: [Symbol])
end

def pod_root(entry)
  entry.split(/[\s\/]/, 2).first
end

def pod_graph(lock)
  lock.fetch('PODS').each_with_object({}) do |entry, graph|
    name, dependencies = entry.is_a?(Hash) ? entry.first : [entry, []]
    abort "Duplicate PODS entry: #{name}" if graph.key?(name)

    graph[name] = dependencies
  end
end

def lock_sections(lock)
  lock.merge('PODS' => pod_graph(lock))
end

def differences(expected, actual, path = [])
  return [] if expected == actual

  case [expected.class, actual.class]
  when [Hash, Hash]
    (expected.keys | actual.keys).flat_map do |key|
      differences(expected.fetch(key, :missing), actual.fetch(key, :missing), path + [key])
    end
  when [Array, Array]
    # Array order carries no dependency meaning. Duplicates remain differences.
    before = expected.tally
    after = actual.tally
    (before.keys | after.keys).filter_map do |entry|
      old_count = before.fetch(entry, 0)
      new_count = after.fetch(entry, 0)
      next if old_count == new_count

      "#{path.join(' / ')}: #{entry.inspect} count #{old_count} -> #{new_count}"
    end
  else
    ["#{path.join(' / ')}: #{expected.inspect} -> #{actual.inspect}"]
  end
end

def assert_equal(expected, actual, context)
  delta = differences(lock_sections(expected), lock_sections(actual))
  abort "#{context}:\n#{delta.join("\n")}" unless delta.empty?
end

def restore_expo_ui_path(baseline, path_witness)
  current = baseline.fetch('EXTERNAL SOURCES').fetch('ExpoUI').fetch(:path)
  previous = path_witness.fetch('EXTERNAL SOURCES').fetch('ExpoUI').fetch(:path)
  abort 'Expected the tagged unpatched ExpoUI 58.0.26 path' unless previous.match?(%r{\A\.\./\.\./\.\./node_modules/\.pnpm/@expo\+ui@58\.0\.26_(?!patch_hash=)[^/]+/node_modules/@expo/ui/ios\z})
  abort 'Expected the hosted patched ExpoUI 58.0.26 path' unless current.start_with?('../../../node_modules/.pnpm/@expo+ui@58.0.26_patch_hash=')

  dependency = baseline.fetch('DEPENDENCIES')
  index = dependency.index("ExpoUI (from `#{current}`)")
  abort 'Missing hosted ExpoUI dependency declaration' unless index

  dependency[index] = "ExpoUI (from `#{previous}`)"
  baseline.fetch('EXTERNAL SOURCES').fetch('ExpoUI')[:path] = previous
  assert_equal(path_witness, baseline, 'Hosted locks differ beyond the documented ExpoUI path')
end

def remove_later_signing_pod(baseline)
  graph = pod_graph(baseline)
  signing = { "#{SIGNING_POD} (1.0.0)" => ['ExpoModulesCore'] }
  entries = graph.select { |entry, _dependencies| pod_root(entry) == SIGNING_POD }
  inbound = graph.select { |_entry, dependencies| dependencies.any? { |dep| pod_root(dep) == SIGNING_POD } }
  abort "Unexpected signing pod declaration or inbound references: #{entries.inspect}, #{inbound.keys.inspect}" unless entries == signing && inbound.empty?

  baseline.fetch('PODS').delete(signing)
  removed = baseline.fetch('DEPENDENCIES').delete("#{SIGNING_POD} (from `#{SIGNING_SOURCE}`)")
  source = baseline.fetch('EXTERNAL SOURCES').delete(SIGNING_POD)
  checksum = baseline.fetch('SPEC CHECKSUMS').delete(SIGNING_POD)
  abort 'Unexpected signing pod source or checksum' unless removed && source == { path: SIGNING_SOURCE } && checksum == '2eb3d18a89cef0e63b8f116dcad8786fa744a196'
  abort 'An additional reference to the later signing pod remains' if YAML.dump(baseline).include?(SIGNING_POD)
end

case ARGV.shift
when 'prepare'
  baseline_path, path_witness, output = ARGV
  baseline = read_lock(baseline_path)
  restore_expo_ui_path(baseline, read_lock(path_witness))
  remove_later_signing_pod(baseline)
  # Keep CocoaPods' original formatting and produce the same bytes on any Ruby.
  text = File.read(path_witness)
  removals = [
    "  - #{SIGNING_POD} (1.0.0):\n    - ExpoModulesCore\n",
    "  - #{SIGNING_POD} (from `#{SIGNING_SOURCE}`)\n",
    "  #{SIGNING_POD}:\n    :path: \"#{SIGNING_SOURCE}\"\n",
    "  #{SIGNING_POD}: 2eb3d18a89cef0e63b8f116dcad8786fa744a196\n"
  ]
  removals.each do |entry|
    abort "Cannot locate the expected lockfile entry: #{entry.strip}" unless text.sub!(entry, '')
  end
  assert_equal(baseline, YAML.safe_load(text, permitted_classes: [Symbol]), 'Projected lock content differs')
  File.write(output, text)
  puts 'Projected the pinned hosted lock: restored the tagged ExpoUI path and removed only the later signing pod.'
when 'verify'
  expected, *actual_paths = ARGV
  abort 'Missing generated lockfiles' if actual_paths.empty?

  actual_paths.each do |actual|
    assert_equal(read_lock(expected), read_lock(actual), "CocoaPods lock differs in #{File.basename(actual)}")
    puts "Verified #{File.basename(actual)}: SHA-256 #{Digest::SHA256.file(actual).hexdigest}"
  end
else
  abort 'Use prepare <baseline> <path-witness> <output> or verify <expected> <actual>...'
end
