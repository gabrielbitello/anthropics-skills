// Ranks a candidate before anyone reads it, so that only what is worth it gets opened.
// Two regular expressions do the reading: INTEREST names the niches a marketplace of
// general-purpose developer tools is short of, GENERIC the subjects it overflows with, and
// a score says which line of a list to open first. This ranks and it refuses; it never
// approves: whatever is harvested still goes through the gate and the review.

// Theme → how its name appears in a description. A term is matched on its own, never inside
// a longer word, and a trailing `*` accepts any ending (`decompil*`). Broad stems and plain
// words with a second meaning are left out on purpose: a false niche costs more to read
// than a missed one, because the list is only there to be short.
const THEMES = {
  formal: [
    'tlaplus', 'tla+', 'lean 4', 'lean4', 'coq', 'agda', 'isabelle', 'alloy', 'model check*', 'model-based test*', 'z3', 'smt solver*',
    'smtlib', 'cvc5', 'dafny', 'kani', 'prusti', 'separation logic', 'theorem prov*', 'proof assistant*', 'proof checker*',
    'dependent type*', 'refinement type*', 'design by contract*', 'correctness proof*',
  ],
  reverse: [
    'ghidra', 'binary ninja', 'binaryninja', 'ida pro', 'idapython', 'radare2', 'r2pipe', 'capstone', 'keystone assembler', 'angr',
    'retdec', 'decompil*', 'disassembl*', 'binary analysis', 'reverse engineer*', 'executable format*', 'dwarf',
    'symbol table*', 'memory forensics', 'volatility3', 'unpacker*', 'code injection', 'dll injection', 'anti-debug*', 'obfuscated code',
  ],
  offensive: [
    'ctf', 'capture the flag', 'pwn', 'rop gadget*', 'shellcode', 'exploit*', 'pentest*', 'penetration test*', 'red team*', 'privilege escalation',
    'burp suite', 'nmap', 'metasploit', 'attack surface', 'threat model*', 'yara', 'malware', 'osint', 'forensic*', 'hash crack*',
    'password crack*', 'buffer overflow', 'use-after-free', 'out-of-bounds', 'hackerone', 'bug bounty', 'zero-day', '0-day',
  ],
  kernel: [
    'ebpf', 'bpftrace', 'xdp', 'ftrace', 'perf trace', 'systemtap', 'kprobe*', 'kernel module*', 'io_uring', 'epoll', 'futex', 'ptrace',
    'strace', 'ltrace', 'dtrace', 'cgroup*', 'syscalls', 'system call*', 'slab allocator', 'page fault*', 'virtual memory', 'bootloader',
    'uefi', 'coreboot', 'interrupt handler*', 'device driver*', 'device tree', 'oom killer', 'page table*', 'memory manager', 'loadable kernel',
    'linux kernel', 'char device*', 'character device*', 'sched-ext', 'sched_ext', 'rcu', 'spinlock*', 'rwlock*', 'workqueue*', 'softirq', 'mmap',
    'i2c', 'spi bus',
  ],
  languages: [
    'llvm', 'mlir', 'compiler backend', 'parser generator*', 'antlr', 'tree-sitter', 'treesitter', 'peg grammar*', 'lexer*', 'parser combinator*',
    'type checker*', 'type inference', 'gradual typing', 'algebraic effect*', 'effect system*', 'linter rule*', 'ast visitor*', 'bytecode',
    'jit compiler*', 'macro system*', 'hygienic macro*', 'semantic analysis', 'name resolution', 'abstract interpretation', 'dataflow analysis',
    'static analysis', 'program synthesis', 'partial evaluation', 'superoptimiz*', 'linker script*', 'calling convention*', 'abi',
    'language server', 'lsp server*', 'code generation', 'compiler*', 'wasmtime', 'wasmer', 'binaryen', 'emscripten', 'webassembly', 'wasm',
    'wasi', 'syntax tree*', 'pretty printer*', 'transpiler*', 'macro expander*', 'garbage collector*', 'interpreter*',
    'type system*', 'delimited continuation*', 'call/cc', 'coroutine*', 'binutils', 'dynamic link*', 'linkers', 'include-what-you-use', 'iwyu',
    'c++ modules', 'cpp-modules', 'ffi bindings', 'protocol analysis',
  ],
  embedded: [
    'fpga', 'verilog', 'systemverilog', 'vhdl', 'rtl design', 'rtl simulation', 'testbench*', 'vivado', 'yosys', 'nextpnr', 'iverilog',
    'verilator', 'firmware', 'microcontroller*', 'esp32', 'esp8266', 'stm32', 'arm cortex', 'risc-v', 'riscv', 'bare-metal',
    'rtos', 'zephyr', 'freeertos', 'jtag', 'homebrew', 'retro', '6502', 'z80', 'game boy', 'gameboy', 'snes', 'famicom', 'msx', 'amiga',
    'commodore', 'dreamcast', 'emulator', 'emulation', 'cycle-accurate', 'chiptune', 'tracker music', 'pcb layout', 'kicad',
    'schematic capture', 'gerber', 'spice simulation', 'circuit design', 'arduino', 'raspberry pi', 'nrf52', 'nrf5',
  ],
  distributed: [
    'raft', 'paxos', 'viewstamped', 'crdt*', 'consensus', 'vector clock*', 'lamport', 'two-phase commit', '2pc', 'quorum',
    'replication log*', 'event sourc*', 'exactly-once', 'at-least-once', 'idempotency', 'gossip protocol*', 'distributed trac*',
    'opentelemetry', 'open telemetry', 'jaeger', 'durable execution', 'dead letter', 'kafka', 'nats', 'rabbitmq', 'linearizab*',
    'snapshot isolation', 'foundationdb', 'tigerbeetle', 'cockroachdb', 'tidb', 'yugabyte', 'etcd', 'zookeeper', 'dynamodb',
    'consistent hash*', 'logical clock*', 'split-brain', 'byzantine', 'leader election', 'write-ahead log*',
  ],
  database: [
    'lsm tree*', 'b-tree', 'b+tree', 'column store*', 'columnar', 'query planner*', 'query optimizer*', 'storage engine*', 'rocksdb',
    'sqlite', 'mvcc', 'page cache', 'sql parser*', 'query language*', 'olap', 'oltp', 'timescale', 'influxdb', 'clickhouse', 'duckdb',
    'transaction log*', 'tombstone*', 'query engine*', 'execution plan*', 'explain plan*', 'index structure*', 'bloom filter*',
    'hyperloglog', 'parquet', 'data lake*', 'lakehouse', 'iceberg', 'dbt', 'datafusion', 'sstable*', 'stored procedure*', 'ann index*',
    'hnsw', 'vector database*', 'embedded database*', 'postgres extension*', 'postgresql extension*', 'query execution',
  ],
  testing: [
    'property-based', 'quickcheck', 'quick check', 'fastcheck', 'fast-check', 'mutation test*', 'mutmut', 'stryker', 'differential test*',
    'diff test*', 'metamorphic', 'golden file*', 'golden master*', 'fuzz*', 'afl++', 'libfuzzer', 'honggfuzz', 'coverage-guided',
    'deterministic sim*', 'simulation-based test*', 'jepsen', 'chaos engineer*', 'chaos mesh', 'fault injection', 'toxiproxy', 'litmus',
    'flaky test*', 'test flak*', 'schemathesis', 'stateful test*', 'symbolic execution', 'concolic', 'test oracle*', 'api fuzz*',
    'approval test*', 'characterization test*', 'record and replay', 'time-travel test*', 'equivalence check*',
  ],
  supply: [
    'sbom', 'syft', 'grype', 'cosign', 'sigstore', 'slsa', 'attestation*', 'provenance', 'reproducible build*', 'hermetic build*',
    'bazel', 'buck2', 'nixos', 'nix shell', 'nixpkgs', 'guix', 'deps.dev', 'osv', 'cve-', 'melange', 'wolfi', 'chainguard', 'in-toto',
    'intoto', 'policy-as-code', 'opa', 'rego', 'cuelang', 'kyverno', 'conftest', 'trivy', 'dependency confusion',
    'typosquat*', 'supply chain', 'signed container*', 'tuf', 'binary transparency', 'buildkit', 'cyclonedx', 'spdx', 'purl', 'vex',
    'rekor', 'fulcio', 'dagger', 'earthly', 'taskfile', 'justfile', 'nix',
  ],
  performance: [
    'cuda', 'gpu kernel*', 'rocm', 'opencl', 'simd', 'avx2', 'avx-512', 'sve', 'x86', 'arm64', 'aarch64', 'assembly', 'assembler',
    'cache line*', 'cache locality', 'false sharing', 'profile-guided', 'pgo', 'lto', 'branchless', 'numa', 'perf stat', 'flame graph*',
    'flamegraph', 'benchmark harness', 'hpc', 'openmp', 'mpi', 'blas', 'lapack', 'zero-copy', 'dpdk', 'kernel bypass', 'arena alloc*',
    'lock-free', 'lockfree', 'wait-free', 'memory order*', 'memory model*', 'rdtsc', 'microbenchmark*', 'tlb', 'prefetch*', 'tensor core*',
    'gnn', 'matmul', 'gemm', 'numba', 'cython', 'sampling profiler', 'instruction set*', 'simdjson', 'memcpy', 'autovectoriz*',
    'cpu pipeline*', 'branch predict*', 'cache coheren*', 'memory barrier*', 'out-of-order', 'speculative execution', 'vtune', 'uprof', 'comptime',
    'cache-oblivious',
  ],
  crypto: [
    'cryptography', 'cryptographic', 'post-quantum', 'pqcrypto', 'ml-kem', 'kyber', 'dilithium', 'sphincs', 'homomorphic', 'fhe',
    'zero-knowledge', 'zk-snark*', 'zk proof*', 'circom', 'noir', 'groth16', 'chacha', 'poly1305', 'threshold signature*',
    'secret sharing', 'shamir', 'key derivation', 'x25519', 'ed25519', 'padding oracle', 'side-channel', 'timing attack*',
    'constant-time', 'hsm', 'yubikey', 'tpm', 'secure enclave', 'passkey*', 'webauthn', 'fido2', 'pki', 'x509', 'acme',
    'certificate transparency', 'keychain', 'age encryption', 'sops', 'kmip', 'ssh-agent', 'hardware token*', 'argon2', 'scrypt',
    'bcrypt', 'keyless signing', 'threshold cryptograph*',
  ],
  science: [
    'bioinformatic*', 'fasta', 'fastq', 'samtools', 'gwas', 'single-cell', 'scanpy', 'biopython', 'protein*', 'molecular', 'genom*',
    'geospatial', 'postgis', 'gdal', 'shapefile*', 'netcdf', 'hydrolog*', 'climate model*', 'seismic', 'remote sensing', 'spectrogram',
    'audio synthesis', 'wavetable', 'biquad', 'fontforge', 'opentype', 'truetype', 'typeface*', 'variable font*', 'font editor*',
    'typography', 'image processing', 'opencv', 'photogrammetry', 'structure-from-motion', 'astropy', 'fits file*', 'radio astronom*',
    'astronom*', 'quantum comput*', 'qiskit', 'drug discovery', 'pharmacolog*', 'computational chem*', 'finite element', 'fenics',
    'computational fluid', 'molecular dynamics', 'monte carlo', 'bayesian inference', 'probabilistic programming', 'epidemiolog*',
    'neuroscience', 'eeg', 'crystallograph*', 'spectroscop*', 'particle physics', 'geolog*', 'oceanograph*', 'cheminformatic*', 'gis',
    'lidar point', 'stereo vision', 'microscop*', 'genomic', 'cartography', 'spatial index*', 'geohash',
  ],
  robotics: [
    'ros2', 'ros 2', 'rosbag', 'rviz', 'gazebo', 'urdf', 'moveit', 'rosbridge', 'px4', 'ardupilot', 'mavlink', 'drone*', 'can bus',
    'canbus', 'socketcan', 'lidar', 'path planning', 'motion planning', 'plc', 'ladder logic', 'iec 61131', 'modbus', 'opc ua', 'opcua',
    'scada', 'robot*', 'nav2', 'teleop', 'flight controller*', 'flight sim*', 'satellite', 'ground station*', 'ccsds', 'avionics',
    'spacecraft', 'autopilot', 'sensor fusion', 'kalman', 'pid tun*', 'actuator*', 'servo', 'cnc', 'g-code', 'gcode', '3d print*',
    'klipper', 'freecad', 'openscad',
  ],
  safety: [
    'autosar', 'iso 26262', 'misra', 'do-178', 'do178', 'arinc', 'iec 62304', 'iec 60601', 'medical device*', 'functional safety',
    'safety-critical', 'as9100', 'en 50128', 'en 50126', 'mil-std', 'common criteria', 'fips 140', 'hazard analysis', 'fmea',
    'fault tree', 'aspice', 'iso 21434', 'un r155',
  ],
  finance: [
    'backtest*', 'quantitative', 'quant trad*', 'quant develop*', 'quant research', 'quant strateg*', 'order book*', 'market making',
    'tick data', 'options pricing', 'black-scholes', 'factor model*', 'portfolio optim*', 'sharpe', 'sortino', 'risk parity',
    'value at risk', 'fix protocol', 'quickfix', 'vectorbt', 'freqtrade', 'nautilus trader*', 'nautilustrader', 'arbitrage', 'defi',
    'solidity', 'evm', 'smart contract*', 'on-chain', 'onchain', 'uniswap', 'mev', 'hledger', 'beancount', 'plain text accounting',
    'double-entry', 'iso 20022', 'swift mt', 'payment rails', 'cap table*', 'reconciliation', 'quantlib', 'derivatives',
    'matching engine*', 'market data', 'candlestick*', 'order flow',
  ],
  telecom: [
    'hl7', 'fhir', 'dicom', 'snomed', 'loinc', 'hipaa', 'clinical', 'icd-10', '5g', 'o-ran', '3gpp', 'lte', 'sip', 'diameter protocol',
    'ss7', 'voip', 'asterisk pbx', 'freeswitch', 'rf planning', 'baseband', 'modem', 'pbx', 'umts', 'gsm', 'sip trunk*', 'webrtc', 'rtmp',
    'srt', 'rtp', 'network slice*', 'edge comput*', 'small cell*', 'mmwave', 'beamforming', 'rf signal*', 'sdr', 'software-defined radio',
    'hackrf', 'rtl-sdr', 'gnuradio', 'zigbee', 'ble', 'lorawan', 'nb-iot', 'mqtt', 'canopen', 'profinet', 'ethercat', 'fieldbus',
    'dnp3', 'iec 61850', 'iec 60870',
  ],
  graphics: [
    'shader*', 'hlsl', 'glsl', 'wgsl', 'vulkan', 'directx', 'dx12', 'd3d12', 'opengl', 'webgl', 'webgpu', 'ray tracing', 'raytracing',
    'path tracing', 'rasteriz*', 'render graph*', 'frame graph*', 'compute shader*', 'netcode', 'rollback netcode', 'client prediction',
    'entity component', 'job system*', 'wwise', 'fmod', 'navmesh', 'behavior tree*', 'behaviour tree*', 'utility ai',
    'procedural animation', 'inverse kinematics', 'motion matching', 'texture compression', 'basis universal', 'ktx2', 'normal map*',
    'signed distance', 'marching cubes', 'mesh simplification', 'computational geometry', 'delaunay', 'convex hull', 'openimageio',
    'colour management', 'color management', 'hdr10', 'tone mapping', 'ocio', 'gltf', 'openusd', 'tessellation', 'geometry shader*',
    'nanite', 'deferred shading', 'g-buffer', 'fsr', 'dlss', 'voxel', 'sdf', 'raymarch*',
  ],
  media: [
    'ffmpeg', 'gstreamer', 'libav', 'video codec*', 'audio codec*', 'jpeg xl', 'jxl', 'avif', 'hevc', 'h.264', 'h265', 'vp9', 'av1',
    'transcod*', 'demux*', 'container format*', 'closed caption*', 'waveform', 'vst', 'auv3', 'audio unit*', 'midi', 'lv2', 'ladspa',
    'audacity', 'synthesiz*', 'dsp', 'convolution reverb', 'physical model*', 'image codec*', 'yuv', 'chroma', 'bit depth',
    'color grading', 'video edit*', 'subtitle format*', 'loudness', 'ebu r128', 'kdenlive', 'vapoursynth', 'avisynth', 'blender',
  ],
  network: [
    'bgp', 'ospf', 'vlan', 'vxlan', 'nftables', 'iptables', 'dns-over-https', 'quic', 'http/3', 'http3', 'tcp congestion', 'bbr',
    'wireguard', 'tailscale', 'netlink', 'pcap', 'libpcap', 'tshark', 'wireshark', 'scapy', 'packet capture', 'ntp', 'ptp',
    'time sync*', 'anycast', 'mpls', 'segment routing', 'evpn', 'openflow', 'p4', 'data plane', 'control plane', 'line rate', 'netflow',
    'sflow', 'ipfix', 'ndp', 'icmp', 'tcpdump', 'haproxy', 'socks5', 'rdma', 'roce', 'infiniband', 'switch chip*', 'asic', 'poe',
    'lldp', 'snmp', 'sfp', 'multicast', 'igmp', 'vrrp', 'hsrp', 'lacp', 'dnssec',
  ],
  text: [
    'unicode', 'normalization form*', 'grapheme', 'bidi', 'icu', 'harfbuzz', 'wcwidth', 'east asian width', 'code page*', 'utf-16',
    'surrogate pair*', 'latex', 'tex macro*', 'bibtex', 'pandoc', 'typst', 'fontconfig', 'markdown parser*', 'markdown ast',
    'commonmark', 'kerning', 'ligature*', 'text segmentation', 'spell check*', 'spellcheck', 'morpholog*', 'lexicon', 'etymolog*',
    'conlang', 'transliteration', 'input method*', 'regex engine*', 'regexp engine*', 'regex debugger*', 'regex explain*', 'earley',
    'glr parser*', 'context-free grammar', 'formal grammar', 'bnf', 'ebnf', 'abnf', 'yacc', 'bison', 're2', 'hyperscan', 'ripgrep',
    'collation', 'diacritic*', 'hangul', 'cjk', 'romaniz*', 'writing system*', 'thesaurus',
  ],
  optimization: [
    'datalog', 'prolog', 'logic programming', 'constraint programming', 'constraint solving', 'minizinc', 'answer set', 'sat solver*',
    'satisfiability', 'maxsat', 'operations research', 'linear programming', 'integer programming', 'mixed-integer', 'or-tools',
    'ortools', 'cvxpy', 'combinatorial optimization', 'vehicle routing', 'travelling salesman', 'traveling salesman', 'knapsack',
    'bin packing', 'constraint satisfaction', 'job shop', 'simulated annealing', 'genetic algorithm*', 'evolutionary algorithm*',
    'gradient-free', 'automatic differentiation', 'symbolic differentiation', 'gurobi', 'cplex', 'glpk', 'pddl', 'planning domain',
    'scheduling problem*', 'cutting stock', 'maximum flow', 'network flow', 'linear algebra', 'simplex', 'interior point',
    'lagrangian', 'convex optimization', 'optimal control', 'model predictive', 'integer linear',
  ],
  agent: [
    'prompt injection', 'injection attack*', 'jailbreak*', 'guardrail*', 'red teaming', 'llm judge*', 'llm-as-judge',
    'eval harness*', 'regression eval*', 'token optimization', 'token optimisation', 'token budget*', 'token accounting',
    'context engineering', 'context rot', 'context compaction', 'memory consolidation', 'episodic memory', 'semantic memory',
    'memory graph*', 'agent trace*', 'trace replay', 'time-travel', 'deterministic replay', 'session replay', 'model routing',
    'llm router*', 'prompt regression', 'promptfoo', 'braintrust', 'skill linter*', 'skill eval*', 'self-improv*', 'reflexion',
    'mcp testing', 'mcp inspector', 'mcp fuzz*', 'agent harness*', 'sandboxing', 'seccomp', 'landlock', 'bubblewrap', 'bwrap',
    'firejail', 'gvisor', 'nsjail', 'agent simulat*', 'world model*', 'least privilege', 'tool poisoning', 'rug pull',
    'lethal trifecta', 'confused deputy', 'indirect prompt injection', 'data exfiltration', 'sandbox escape', 'trojan source',
    'backdoor*', 'loop detect*', 'degenerate loop*', 'token efficiency', 'prompt compression',
  ],
  'local-llm': [
    'ollama', 'llama.cpp', 'llamacpp', 'gguf', 'ggml', 'vllm', 'sglang', 'exllama', 'mlx', 'lora*', 'fine-tun*', 'distill*',
    'quantized model*', 'kv cache', 'prompt caching', 'context caching', 'speculative decoding', 'continuous batching',
    'tensor parallel*', 'inference engine*', 'reranker*', 'rag pipeline*', 'retrieval-augmented', 'beam search', 'top-p',
    'constrained decoding', 'grammar-constrained', 'gbnf', 'cpu inference', 'edge inference', 'on-device', 'coreml', 'tensorrt',
    'openvino', 'ncnn', 'tflite', 'tokeniz*', 'embedding model*', 'sentence-transformers', 'semantic search', 'flash attention',
    'paged attention', 'awq', 'gptq', 'exl2', 'openai-compatible', 'inference server*', 'tokenizer*',
  ],
  legacy: [
    'cobol', 'pl/i', 'pl1', 'jcl', 'as400', 'iseries', 'ibm i', 'rpgile', 'rpg iv', 'fortran', 'delphi', 'vb6', 'visual basic',
    'powerbuilder', 'mainframe', 'z/os', 'zos', 'cics', 'db2', 'y2k', 'punch card*', 'tape drive*', 'mvs', 'tso', 'ispf', 'rexx',
    'foxpro', 'winforms', 'silverlight', 'actionscript', 'applet*', 'pascal', 'haskell', 'ocaml', 'common lisp', 'elisp', 'erlang',
    'elixir', 'smalltalk', 'lisp', 'apl', 'kdb', 'object pascal', 'tcl', 'expect script*', 'perl',
  ],
  systems: [
    'time-travel debug*', 'record-replay', 'rr recorder', 'core dump*', 'crash dump*', 'symbol server*', 'gdb', 'lldb', 'valgrind',
    'sanitizer*', 'asan', 'tsan', 'ubsan', 'msan', 'leak detect*', 'heap profil*', 'gc tuning', 'inotify', 'fswatch', 'watchman',
    'incremental build*', 'remote cache', 'compile_commands.json', 'ccache', 'sccache', 'initramfs', 'systemd', 'openrc', 'runit',
    'journalctl', 'dbus', 'udev', 'bios', 'kernel panic', 'pid 1', 'zombie process', 'chroot', 'qemu', 'hypervisor', 'kvm', 'xen',
  ],
};

// What most of the marketplace is already about: the subjects a candidate shares with it.
// Ecosystem words (MCP, skill, agent) are left out: every candidate has them.
const COMMON = [
  'commit*', 'pull request*', 'code review*', 'pr review*', 'tdd', 'test-driven', 'unit test*', 'spec-driven',
  'specification-driven', 'speckit', 'project planning', 'sprint planning', 'brainstorm*', 'boilerplate', 'starter kit*',
  'starter template*', 'scaffold*', 'landing page*', 'design system*', 'frontend', 'front-end', 'full-stack', 'fullstack', 'react',
  'next.js', 'vue', 'angular', 'svelte', 'tailwind', 'best practice*', 'clean code', 'refactor*', 'debugg*', 'release note*', 'changelog',
  'semantic version*', 'awesome', 'curated list', 'prompt engineer*', 'productivity', 'note-taking', 'second brain', 'obsidian',
  'notion', 'slack', 'jira', 'meeting notes', 'resume*', 'cover letter*', 'writing assistant', 'writing style', 'content creation',
  'content marketing', 'seo', 'social media', 'linkedin', 'youtube', 'sales', 'crm', 'lead generation', 'recruit*', 'onboarding',
  'interview*', 'okr*', 'roadmap', 'stakeholder*', 'go-to-market', 'product management', 'product manager', 'data analysis', 'excel',
  'spreadsheet*', 'powerpoint', 'docx', 'pdf', 'pptx', 'xlsx', 'kubernetes', 'docker', 'terraform', 'devops', 'ci/cd', 'cicd',
  'microservice*', 'graphql', 'api design', 'rest api', 'authentication', 'oauth', 'web app*', 'mobile app*', 'flutter',
  'react native', 'game dev*', 'unity', 'godot', 'unreal', 'subagent*', 'multi-agent', 'orchestrat*', 'coding agent*',
  'incident response', 'observability', 'monitoring', 'logging', 'security scanning', 'vulnerabilit*', 'accessibility', 'a11y',
  'backend', 'migration*', 'moderniz*',
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One expression for every term. A term starts at a word boundary (never inside a longer
// word), takes any run of spaces or hyphens where it has a space, and keeps its ending free
// when it ends in `*`. Two things here are load-bearing. A thousand alternatives behind a
// look-behind cost a quarter of a second per page; behind `\b`, under a millisecond. And the
// expression carries no `i` or `u`: the text is lower-cased once instead (see `triage`), because
// with those flags the engine folds case at every position and a description of 250 characters
// costs 47 milliseconds instead of 2 — on ten thousand registry entries, minutes against seconds.
function compile(groups) {
  const owner = new Map();
  const parts = [];
  for (const [group, terms] of Object.entries(groups)) {
    for (const raw of terms) {
      const term = raw.toLowerCase().replace(/[\s-]+/g, ' ');
      if (owner.has(term)) throw new Error(`"${term}" is listed twice`);
      owner.set(term, group);
      const stem = term.endsWith('*');
      parts.push(`\\b${escapeRe(stem ? term.slice(0, -1) : term).split(' ').join('[\\s-]+')}${stem ? '' : '(?!\\w)'}`);
    }
  }
  return {
    find: new RegExp(parts.join('|'), 'g'),
    // The group a match belongs to: its term, with the separators put back and the ending a stem accepted taken off.
    groupOf(match) {
      let s = match.toLowerCase().replace(/[\s-]+/g, ' ');
      while (s.length > 1 && !owner.has(s) && !owner.has(`${s}*`)) s = s.slice(0, -1);
      return owner.get(s) ?? owner.get(`${s}*`) ?? null;
    },
  };
}

export const INTEREST = compile(THEMES);
export const GENERIC = compile({ common: COMMON });

// One word per theme, for the indexes that are searched by keyword.
export const PROBES = Object.values(THEMES).map((terms) => terms.find((t) => /^[\w.+-]+$/.test(t)));

const MAX_CHARS = 4000;
const MIN_CHARS = 20;
const RANKS = [[4, 'high'], [2, 'look'], [1, 'low'], [0, 'flat'], [-Infinity, 'off']];

// What a candidate is about, read from a few lines of text: the niches it names, the subjects
// it shares with most of the marketplace, and a score to sort by — two points per niche (four
// count). A common subject counts against a candidate only when it names no niche at all: the
// vocabulary of a niche (an eBPF tracer observes, monitors and debugs) is not the niche's fault.
// Two off when there is almost nothing to read and no niche in it: a skill called `ebpf` is short and exact.
export function triage(text) {
  const s = String(text ?? '').toLowerCase().slice(0, MAX_CHARS);
  const themes = new Set();
  const common = new Set();
  for (const m of s.matchAll(INTEREST.find)) themes.add(INTEREST.groupOf(m[0]));
  for (const m of s.matchAll(GENERIC.find)) common.add(m[0].toLowerCase().replace(/[\s-]+/g, ' '));
  const bare = s.trim().length < MIN_CHARS && !themes.size;
  const score = 2 * Math.min(themes.size, 4) - (themes.size ? 0 : Math.min(common.size, 3)) - (bare ? 2 : 0);
  return { score, rank: RANKS.find(([min]) => score >= min)[1], themes: [...themes].sort(), common: [...common].sort() };
}
