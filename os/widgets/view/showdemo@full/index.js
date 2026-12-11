// view.showdemo@full - reusable pager-backed Mermaid syntax demo.
// Reload marker: refreshes inline pages after Mermaid renderer edits.

var DEMO_PAGES = [
  {
    title: 'Flowchart',
    type: 'mermaid',
    mermaid:
      'flowchart TD\n' +
      '  A([Start]) -->|plain| B[Rectangle]\n' +
      '  B --> C{Decision}\n' +
      '  C -->|store| D[(Database)]\n' +
      '  C -. skip .-> E[[Subroutine]]\n' +
      '  D ==> F{{Render}}\n' +
      '  E --> F\n',
    text: 'Flowchart: directions, labels, arrows, and shapes.'
  },
  {
    title: 'Sequence',
    type: 'mermaid',
    mermaid:
      'sequenceDiagram\n' +
      '  actor U as User\n' +
      '  participant A as App\n' +
      '  participant R as Renderer\n' +
      '  U->>A: open page\n' +
      '  activate A\n' +
      '  loop each page\n' +
      '  A->>R: parse source\n' +
      '  R-->>A: layout result\n' +
      '  end\n' +
      '  alt has note\n' +
      '  Note over A,R: notes and blocks become readable rows\n' +
      '  else no note\n' +
      '  A-->>R: skip annotation\n' +
      '  end\n' +
      '  deactivate A\n' +
      '  A-->>U: paint frame\n',
    text: 'Sequence: actors, participants, messages, replies, and notes.'
  },
  {
    title: 'Class',
    type: 'mermaid',
    mermaid:
      'classDiagram\n' +
      '  class Parser {\n' +
      '    +diagramType()\n' +
      '    +parse()\n' +
      '  }\n' +
      '  class Renderer {\n' +
      '    +layout()\n' +
      '    +renderPage()\n' +
      '  }\n' +
      '  Diagram --> Parser : selects\n' +
      '  Renderer <|-- Parser : data\n' +
      '  Parser : +validate()\n',
    text: 'Class: fields and methods render inside boxes.'
  },
  {
    title: 'State',
    type: 'mermaid',
    mermaid:
      'stateDiagram-v2\n' +
      '  [*] --> Loading\n' +
      '  Loading --> Parsed: ok\n' +
      '  Loading --> Checked: branch\n' +
      '  Parsed --> Drawn\n' +
      '  Checked --> Drawn\n' +
      '  note right of Drawn: native state nodes\n' +
      '  Drawn --> [*]\n',
    text: 'State: terminals, notes, branches, and transition labels.'
  },
  {
    title: 'ER',
    type: 'mermaid',
    mermaid:
      'erDiagram\n' +
      '  PAGE {\n' +
      '    string title\n' +
      '    string mermaid\n' +
      '  }\n' +
      '  DIAGRAM {\n' +
      '    string family\n' +
      '    int node_count\n' +
      '  }\n' +
      '  PAGE ||--o{ DIAGRAM : contains\n' +
      '  DIAGRAM ||--|| PARSER : selects\n',
    text: 'ER: attributes plus cardinality relationships.'
  },
  {
    title: 'Mindmap',
    type: 'mermaid',
    mermaid:
      'mindmap\n' +
      '  root((Mermaid))\n' +
      '    Node graphs\n' +
      '      Flowchart\n' +
      '      State\n' +
      '      ER\n' +
      '    Time views\n' +
      '      Gantt\n' +
      '      Journey\n' +
      '    Structured\n' +
      '      C4\n' +
      '      Sankey\n',
    text: 'Mindmap: indented source renders as a native tree.'
  },
  {
    title: 'Gantt',
    type: 'mermaid',
    mermaid:
      'gantt\n' +
      '  title Widget rollout\n' +
      '  dateFormat  YYYY-MM-DD\n' +
      '  section Parse\n' +
      '  Detect family :done, 2026-07-01, 2d\n' +
      '  Build model :done, 2026-07-03, 2d\n' +
      '  section Demo\n' +
      '  Pager content :active, 2026-07-05, 2d\n' +
      '  section Verify\n' +
      '  Render pages : 2026-07-07, 1d\n',
    text: 'Gantt and journey-style diagrams render as labeled bars.'
  },
  {
    title: 'Journey',
    type: 'mermaid',
    mermaid:
      'journey\n' +
      '  title Reading a diagram\n' +
      '  section Source\n' +
      '    Write Mermaid: 5: User\n' +
      '    Save widget: 4: User\n' +
      '  section Render\n' +
      '    Parse family: 4: System\n' +
      '    Draw page: 5: System\n',
    text: 'Journey: sections and scored tasks as bars.'
  },
  {
    title: 'Pie',
    type: 'mermaid',
    mermaid:
      'pie showData\n' +
      '  title Render coverage\n' +
      '  "Graph-like" : 45\n' +
      '  "Timeline/list" : 25\n' +
      '  "Chart views" : 20\n' +
      '  "Raw structure" : 10\n',
    text: 'Pie: native circle plus percentage legend.'
  },
  {
    title: 'Git Graph',
    type: 'mermaid',
    mermaid:
      'gitGraph\n' +
      '  commit id: "start"\n' +
      '  branch feature\n' +
      '  checkout feature\n' +
      '  commit id: "parser"\n' +
      '  commit id: "demo"\n' +
      '  checkout main\n' +
      '  merge feature\n' +
      '  commit id: "ship"\n',
    text: 'Git graph: commands become a readable commit rail.'
  },
  {
    title: 'Timeline',
    type: 'mermaid',
    mermaid:
      'timeline\n' +
      '  title Mermaid widget\n' +
      '  Original : flowchart and sequence\n' +
      '  Extend : class, state, ER, mindmap\n' +
      '  Complete : requirement, C4, block, packet, architecture\n',
    text: 'Timeline: milestones render as a vertical event rail.'
  },
  {
    title: 'Quadrant',
    type: 'mermaid',
    mermaid:
      'quadrantChart\n' +
      '  title Native support map\n' +
      '  x-axis Simple --> Complex\n' +
      '  y-axis Basic --> Native\n' +
      '  Flowchart: [0.18, 0.92]\n' +
      '  Sequence: [0.35, 0.86]\n' +
      '  Gantt: [0.50, 0.70]\n' +
      '  C4: [0.82, 0.35]\n',
    text: 'Quadrant: axes and points as a scatter view.'
  },
  {
    title: 'Requirement',
    type: 'mermaid',
    mermaid:
      'requirementDiagram\n' +
      '  requirement render_anything {\n' +
      '    id: 1\n' +
      '    text: Mermaid source should not go blank\n' +
      '    risk: low\n' +
      '    verifymethod: inspection\n' +
      '  }\n' +
      '  element widget {\n' +
      '    type: software\n' +
      '  }\n' +
      '  widget - satisfies -> render_anything\n',
    text: 'Requirement: requirement and element blocks render as cards.'
  },
  {
    title: 'Sankey',
    type: 'mermaid',
    mermaid:
      'sankey-beta\n' +
      '  Source,Parser,8\n' +
      '  Parser,Graph renderer,5\n' +
      '  Parser,Requirement cards,3\n' +
      '  Graph renderer,Screen,5\n' +
      '  Requirement cards,Screen,3\n',
    text: 'Sankey-beta: source, target, and value rows.'
  },
  {
    title: 'XY Chart',
    type: 'mermaid',
    mermaid:
      'xyChart-beta\n' +
      '  title "Render coverage"\n' +
      '  x-axis [flow, seq, class, state, er]\n' +
      '  y-axis "support" 0 --> 100\n' +
      '  bar [95, 90, 70, 75, 70]\n' +
      '  line [80, 85, 76, 78, 74]\n',
    text: 'XY chart beta: declarations remain visible.'
  },
  {
    title: 'Block',
    type: 'mermaid',
    mermaid:
      'block-beta\n' +
      '  columns 3\n' +
      '  source["Source"] parser["Parser"] model["Model"]\n' +
      '  renderer["Renderer"] screen["Screen"]\n' +
      '  source --> parser --> model --> renderer --> screen\n',
    text: 'Block beta: columns and chains render as a native grid.'
  },
  {
    title: 'Architecture',
    type: 'mermaid',
    mermaid:
      'architecture-beta\n' +
      '  group app(cloud)[App]\n' +
      '  service pager(server)[Pager] in app\n' +
      '  service mermaid(database)[Mermaid] in app\n' +
      '  pager:R -- L:mermaid\n',
    text: 'Architecture beta: groups, services, and links render natively.'
  },
  {
    title: 'Packet',
    type: 'mermaid',
    mermaid:
      'packet-beta\n' +
      '  title Render request\n' +
      '  0-15: "spec"\n' +
      '  16-31: "params"\n' +
      '  32-63: "page content"\n',
    text: 'Packet beta: field rows render as text.'
  },
  {
    title: 'C4',
    type: 'mermaid',
    mermaid:
      'C4Context\n' +
      '  title Mermaid widget context\n' +
      '  Person(user, "User")\n' +
      '  System(widget, "ShowDemo Widget")\n' +
      '  System(renderer, "Native Renderer")\n' +
      '  Rel(user, widget, "opens")\n' +
      '  Rel(widget, renderer, "draws")\n',
    text: 'C4: people, systems, and relationships render natively.'
  }
];

module.exports = {
  name: 'view.showdemo',
  params: {},

  render: function(ctx, env) {
    var p = env.params || {};
    env.render('app.pager@full()', {
      x: 0,
      y: 0,
      w: env.w,
      h: env.h,
      embedded: true,
      focus: true,  // arrow keys page with no tap first (no onInput here)
      params: {
        demoVersion: 'scale-stable-13',
        pages: p.pages || DEMO_PAGES
      }
    });
  }
};
