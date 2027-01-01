(() => {
  // Comprehensive native emoji catalog (~950 emojis across 10 categories) with
  // English & German search keywords and optional Fitzpatrick skin-tone support.
  const SKIN_TONES = [
    { id: "", label: "Default", swatch: "👋" },
    { id: "\u{1F3FB}", label: "Light", swatch: "👋🏻" },
    { id: "\u{1F3FC}", label: "Medium-Light", swatch: "👋🏼" },
    { id: "\u{1F3FD}", label: "Medium", swatch: "👋🏽" },
    { id: "\u{1F3FE}", label: "Medium-Dark", swatch: "👋🏾" },
    { id: "\u{1F3FF}", label: "Dark", swatch: "👋🏿" },
  ];

  // Base hand/gesture/people emojis that cleanly accept a trailing Fitzpatrick skin tone modifier
  const TONEABLE = new Set([
    "👋","🤚","🖐️","✋","🖖","🫱","🫲","🫳","🫴","👌","🤌","🤏","✌️","🤞","🫰","🤟","🤘","🤙",
    "👈","👉","👆","🖕","👇","☝️","🫵","👍","👎","✊","👊","🤛","🤜","👏","🙌","🫶","👐","🤲","🙏",
    "✍️","💅","🤳","💪","🦵","🦶","👂","🦻","👃","👶","👧","🧒","👦","👩","🧑","👨","👵","🧓","👴",
    "👮","🕵️","💂","🥷","👷","🫅","🤴","👸","👳","👲","🧕","🤵","👰","🤰","🫃","🫄","🤱","👼",
    "🎅","🤶","🦸","🦹","🧙","🧚","🧛","🧜","🧝","💆","💇","🚶","🧍","🧎","🏃","💃","🕺","🧖",
    "🧗","🏇","🏂","🏌️","🏄","🚣","🏊","⛹️","🏋️","🚴","🚵","🤸","🤽","🤾","🤹","🧘","🛀","🛌"
  ]);

  function applySkinTone(emoji, tone) {
    if (!tone || !TONEABLE.has(emoji)) return emoji;
    // Strip trailing variation selector FE0F before appending skin tone modifier
    const base = emoji.endsWith("\uFE0F") ? emoji.slice(0, -1) : emoji;
    return base + tone;
  }

  // Format: [emoji, keywords]
  const CATEGORIES = [
    {
      id: "smileys",
      icon: "😀",
      title: "Smileys & Emotion",
      keywords: "face smiley emotion mood gesicht lachen traurig wut",
      items: [
        ["😀","grin happy smile lachen froh"],["😃","grin big smile happy"],["😄","grin laugh happy"],["😁","beam grin teeth smile"],
        ["😆","laugh xd haha lachen"],["😅","sweat smile relief nervous"],["🤣","rofl laugh lol haha lachen"],["😂","joy tears laugh lol haha lachen"],
        ["🙂","slight smile ok"],["🙃","upside down silly"],["🫠","melting hot awkward"],["😉","wink zwinkern"],
        ["😊","blush smile warm happy nett"],["😇","angel innocent halo engel"],["🥰","love hearts adore liebe"],["😍","heart eyes love crush liebe"],
        ["🤩","star struck wow amazed"],["😘","kiss love kuss"],["😗","kissing"],["☺️","relaxed smile"],
        ["😚","kiss closed eyes"],["😙","kiss smile"],["🥲","smile tear proud bit sad"],["😋","yum delicious tasty lecker"],
        ["😛","tongue playful zunge"],["😜","wink tongue crazy"],["🤪","zany goofy crazy verrückt"],["😝","squint tongue"],
        ["🤑","money rich dollar geld"],["🤗","hug warm umarmen"],["🤭","giggle oops hand mouth"],["🫢","gasp shock oops"],
        ["🫣","peek shy scared"],["🤫","shush quiet secret leise"],["🤔","think hmm wonder denken"],["🫡","salute respect aye"],
        ["🤐","zip mouth quiet secret"],["🤨","raised eyebrow skeptical"],["😐","neutral meh"],["😑","expressionless blank"],
        ["😶","no mouth silent"],["🫥","dotted line invisible"],["😶‍🌫️","head in clouds foggy"],["😏","smirk sly"],
        ["😒","unamused annoyed"],["🙄","eye roll whatever"],["😬","grimace awkward eek"],["😮‍💨","exhale sigh relief"],
        ["🤥","liar pinocchio nose"],["🫨","shaking face shock"],["😌","relieved peaceful calm"],["😔","pensive sad down"],
        ["😪","sleepy tired müde"],["🤤","drool yum"],["😴","sleep zzz tired schlafen"],["😷","mask sick medical krank"],
        ["🤒","fever thermometer sick krank"],["🤕","bandage hurt injured"],["🤢","nauseated sick green"],["🤮","vomit puke sick"],
        ["🤧","sneeze tissue cold"],["🥵","hot sweating heat heiß"],["🥶","cold freezing ice kalt"],["🥴","woozy dizzy drunk"],
        ["😵","dizzy knockout"],["😵‍💫","spiral eyes confused"],["🤯","mind blown explode wow"],["🤠","cowboy hat yeehaw"],
        ["🥳","party celebrate birthday feiern"],["🥸","disguise glasses incognito"],["😎","cool sunglasses shades"],["🤓","nerd geek smart"],
        ["🧐","monocle inspect fancy"],["😕","confused unsure"],["🫤","diagonal mouth meh"],["😟","worried anxious sorge"],
        ["🙁","frown slight sad"],["☹️","frown sad traurig"],["😮","open mouth wow surprise"],["😯","hushed surprised"],
        ["😲","astonished shocked wow"],["😳","flushed embarrassed shy"],["🥺","pleading puppy eyes please"],["🥹","holding back tears moved"],
        ["😦","frowning open"],["😧","anguished"],["😨","fearful scared angst"],["😰","anxious sweat nervous"],
        ["😥","sad relieved"],["😢","cry sad tear weinen traurig"],["😭","sob loud cry weinen"],["😱","scream fear omg angst"],
        ["😖","confounded"],["😣","persevere struggle"],["😞","disappointed sad"],["😓","downcast sweat"],
        ["😩","weary tired"],["😫","tired exhausted"],["🥱","yawn bored sleepy gähnen"],["😤","triumph huff steam"],
        ["😡","angry mad red wütend"],["😠","angry mad wut"],["🤬","swearing cursing angry"],["😈","devil smile naughty teufel"],
        ["👿","angry devil imp"],["💀","skull dead rip totenkopf"],["☠️","skull crossbones danger"],["💩","poop shit"],
        ["🤡","clown funny"],["👹","ogre monster"],["👺","goblin"],["👻","ghost boo halloween geist"],
        ["👽","alien ufo space"],["👾","space invader game"],["🤖","robot ai bot"],["😺","cat smile katze"],
        ["😸","cat grin"],["😹","cat joy laugh"],["😻","cat heart eyes love"],["😼","cat smirk"],
        ["😽","cat kiss"],["🙀","cat weary shock"],["😿","cat cry sad"],["😾","cat pout angry"],
        ["🙈","see no evil monkey affe"],["🙉","hear no evil monkey"],["🙊","speak no evil monkey"],
        ["💬","speech bubble chat talk"],["💭","thought bubble think"],["🗯️","anger bubble"],["💤","zzz sleep"]
      ],
    },
    {
      id: "people",
      icon: "👋",
      title: "People & Gestures",
      keywords: "hand gesture body person family people hände daumen winken",
      items: [
        ["👋","wave hello bye hi winken hallo tschüss"],["🤚","raised back hand stop"],["🖐️","hand fingers splayed five"],["✋","raised hand stop high five"],
        ["🖖","vulcan spock live long"],["🫱","rightwards hand"],["🫲","leftwards hand"],["🫳","palm down"],
        ["🫴","palm up"],["👌","ok perfect nice gut"],["🤌","pinched fingers italian chef"],["🤏","pinching small tiny"],
        ["✌️","peace victory two frieden"],["🤞","crossed fingers luck glück"],["🫰","finger heart money snap"],["🤟","love you rock"],
        ["🤘","rock on metal horns"],["🤙","call me shaka hang loose"],["👈","point left links"],["👉","point right rechts"],
        ["👆","point up oben"],["🖕","middle finger"],["👇","point down unten"],["☝️","index up one"],
        ["🫵","point at you"],["👍","thumbs up yes like good ok daumen hoch gut"],["👎","thumbs down no dislike bad daumen runter"],
        ["✊","raised fist power"],["👊","fist bump punch bro"],["🤛","left fist bump"],["🤜","right fist bump"],
        ["👏","clap applause bravo klatschen"],["🙌","raising hands yay hooray"],["🫶","heart hands love danke"],["👐","open hands"],
        ["🤲","palms up together"],["🤝","handshake deal agree"],["🙏","pray please thanks namaste bitte danke"],
        ["✍️","writing pen hand schreiben"],["💅","nail polish fabulous"],["🤳","selfie phone"],["💪","muscle strong flex gym kraft"],
        ["🦾","mechanical arm robot"],["🦵","leg"],["🦶","foot"],["👂","ear listen hören"],
        ["🦻","ear hearing aid"],["👃","nose smell"],["🧠","brain smart think gehirn"],["🫀","anatomical heart"],
        ["🫁","lungs"],["🦷","tooth"],["🦴","bone"],["👀","eyes look see watch augen"],
        ["👁️","eye"],["👅","tongue"],["👄","lips mouth"],["🫦","biting lip"],
        ["👶","baby child kind"],["🧒","child"],["👦","boy junge"],["👧","girl mädchen"],
        ["🧑","person"],["👨","man mann"],["👩","woman frau"],["🧓","older person"],
        ["👴","old man grandpa opa"],["👵","old woman grandma oma"],["👨‍💻","technologist coder dev"],["👩‍💻","technologist coder dev"],
        ["🧑‍💻","developer programmer coder"],["👨‍⚕️","doctor medic arzt"],["👩‍⚕️","doctor medic ärztin"],["👨‍🍳","chef cook koch"],
        ["👩‍🍳","chef cook köchin"],["👨‍🎓","student graduate"],["👩‍🎓","student graduate"],["👨‍🚀","astronaut space"],
        ["👩‍🚀","astronaut space"],["👮","police officer polizei"],["🕵️","detective spy"],["💂","guard"],
        ["🥷","ninja stealth"],["👷","construction worker"],["🤴","prince"],["👸","princess"],
        ["🤵","tuxedo groom"],["👰","bride wedding"],["👼","baby angel"],["🎅","santa christmas weihnachten"],
        ["🤶","mrs claus christmas"],["🦸","superhero hero"],["🦹","supervillain"],["🧙","wizard mage magic"],
        ["🧚","fairy"],["🧛","vampire"],["🧜","merperson"],["🧝","elf"],
        ["🚶","walking stroll gehen"],["🏃","running jog sprint laufen"],["💃","dancer woman party tanzen"],["🕺","dancer man disco tanzen"],
        ["🧘","yoga meditate zen"],["🛌","sleeping bed"],["🫂","people hugging hug umarmen"],["👪","family familie"]
      ],
    },
    {
      id: "hearts",
      icon: "❤️",
      title: "Hearts & Celebrations",
      keywords: "love heart party celebrate star sparkle liebe herz feiern",
      items: [
        ["❤️","red heart love liebe herz"],["🩷","pink heart love"],["🧡","orange heart"],["💛","yellow heart"],
        ["💚","green heart"],["🩵","light blue heart"],["💙","blue heart"],["💜","purple heart"],
        ["🖤","black heart"],["🩶","grey heart"],["🤍","white heart"],["🤎","brown heart"],
        ["❤️‍🔥","heart on fire passion"],["❤️‍🩹","mending heart heal"],["💔","broken heart sad"],["❣️","heart exclamation"],
        ["💕","two hearts love"],["💞","revolving hearts"],["💓","beating heart"],["💗","growing heart"],
        ["💖","sparkling heart"],["💘","heart arrow cupid"],["💝","heart ribbon gift"],["💟","heart decoration"],
        ["💋","kiss mark lips"],["💌","love letter mail"],["💐","bouquet flowers blumen"],["💍","ring wedding engaged"],
        ["✨","sparkles magic shine glitzer"],["🌟","glowing star stern"],["⭐","star stern"],["💫","dizzy shooting star"],
        ["🔥","fire lit hot flame feuer"],["⚡","lightning bolt fast blitz"],["💥","boom collision explosion"],["💢","anger symbol"],
        ["💦","sweat droplets water"],["💨","dash wind fast"],["💯","100 hundred perfect score"],["🎉","party popper tada congrats feiern"],
        ["🎊","confetti ball celebrate"],["🎈","balloon birthday"],["🎁","gift present birthday geschenk"],["🎀","ribbon bow"],
        ["🎂","birthday cake torte"],["🕯️","candle kerze"],["🧨","firecracker"],["🎆","fireworks feuerwerk"],
        ["🎇","sparkler"],["🏆","trophy winner cup pokal"],["🥇","gold medal first 1st"],["🥈","silver medal second 2nd"],
        ["🥉","bronze medal third 3rd"],["🏅","sports medal"],["🎖️","military medal"],["👑","crown king queen krone"],
        ["💎","gem diamond jewel diamant"],["🪄","magic wand"],["🔮","crystal ball fortune"],["🧿","nazar amulet"],
        ["🍀","four leaf clover luck glück"],["🌈","rainbow pride regenbogen"],["☀️","sun bright sonne"],["🥂","clinking glasses cheers prost"]
      ],
    },
    {
      id: "nature",
      icon: "🌿",
      title: "Animals & Nature",
      keywords: "animal pet flower tree weather sun moon tier hund katze natur wetter",
      items: [
        ["🐶","dog puppy pet hund"],["🐱","cat kitty pet katze"],["🐭","mouse maus"],["🐹","hamster"],
        ["🐰","rabbit bunny hase"],["🦊","fox fuchs"],["🐻","bear bär"],["🐼","panda"],
        ["🐻‍❄️","polar bear eisbär"],["🐨","koala"],["🐯","tiger"],["🦁","lion löwe"],
        ["🐮","cow kuh"],["🐷","pig schwein"],["🐸","frog frosch"],["🐵","monkey affe"],
        ["🐔","chicken huhn"],["🐧","penguin pinguin"],["🐦","bird vogel"],["🐤","chick küken"],
        ["🦆","duck ente"],["🦅","eagle adler"],["🦉","owl eule"],["🦇","bat fledermaus"],
        ["🐺","wolf"],["🐗","boar wildschwein"],["🐴","horse pferd"],["🦄","unicorn einhorn"],
        ["🐝","bee honey biene"],["🪱","worm"],["🐛","bug caterpillar raupe"],["🦋","butterfly schmetterling"],
        ["🐌","snail schnecke"],["🐞","ladybug marienkäfer"],["🐜","ant ameise"],["🕷️","spider spinne"],
        ["🦂","scorpion"],["🐢","turtle schildkröte"],["🐍","snake schlange"],["🦎","lizard eidechse"],
        ["🦖","t-rex dinosaur dino"],["🦕","sauropod dinosaur dino"],["🐙","octopus krake"],["🦑","squid"],
        ["🦐","shrimp"],["🦀","crab krabbe"],["🐡","blowfish"],["🐠","tropical fish fisch"],
        ["🐟","fish fisch"],["🐬","dolphin delfin"],["🐳","whale wal"],["🐋","whale"],
        ["🦈","shark hai"],["🐊","crocodile krokodil"],["🐘","elephant elefant"],["🦏","rhino"],
        ["🦛","hippo"],["🦒","giraffe"],["🦘","kangaroo"],["🐪","camel kamel"],
        ["🦙","llama"],["🦌","deer hirsch"],["🐕","dog"],["🐈","cat"],
        ["🐈‍⬛","black cat"],["🐓","rooster"],["🦚","peacock"],["🦜","parrot papagei"],
        ["🦢","swan schwan"],["🦩","flamingo"],["🕊️","dove peace taube"],["🦝","raccoon waschbär"],
        ["🦔","hedgehog igel"],["🐿️","chipmunk eichhörnchen"],["🐾","paw prints pfoten"],
        ["🌸","cherry blossom flower blume"],["💮","white flower"],["🪷","lotus"],["🌹","rose flower"],
        ["🥀","wilted rose"],["🌺","hibiscus flower"],["🌻","sunflower sonnenblume"],["🌼","blossom"],
        ["🌷","tulip tulpe"],["🪻","hyacinth"],["🌱","seedling sprout pflanze"],["🪴","potted plant"],
        ["🌲","evergreen pine tree baum"],["🌳","deciduous tree baum"],["🌴","palm tree palme"],["🌵","cactus kaktus"],
        ["🌿","herb leaf blatt"],["☘️","shamrock"],["🍀","clover luck klee"],["🍁","maple leaf autumn herbst"],
        ["🍂","fallen leaves autumn"],["🍃","leaf fluttering wind"],["🍄","mushroom pilz"],["🌍","earth europe africa welt erde"],
        ["🌎","earth americas"],["🌏","earth asia"],["🌕","full moon vollmond"],["🌙","crescent moon mond"],
        ["☀️","sun sunny sonne"],["🌤️","sun small cloud"],["⛅","partly cloudy"],["🌥️","mostly cloudy"],
        ["☁️","cloud wolke"],["🌧️","rain cloud regen"],["⛈️","thunderstorm gewitter"],["🌩️","lightning cloud"],
        ["❄️","snowflake snow winter schnee"],["☃️","snowman schneemann"],["🌬️","wind face"],["🌪️","tornado"],
        ["🌊","ocean wave water welle meer"],["💧","water droplet"],["☔","umbrella rain schirm"]
      ],
    },
    {
      id: "food",
      icon: "🍕",
      title: "Food & Drink",
      keywords: "food drink eat fruit coffee beer wine cake essen trinken kaffee bier",
      items: [
        ["🍏","green apple apfel"],["🍎","red apple apfel"],["🍐","pear birne"],["🍊","orange tangerine"],
        ["🍋","lemon zitrone"],["🍌","banana banane"],["🍉","watermelon melone"],["🍇","grapes trauben"],
        ["🍓","strawberry erdbeere"],["🫐","blueberries blaubeeren"],["🍈","melon"],["🍒","cherries kirschen"],
        ["🍑","peach pfirsich"],["🥭","mango"],["🍍","pineapple ananas"],["🥥","coconut kokosnuss"],
        ["🥝","kiwi"],["🍅","tomato tomate"],["🍆","eggplant aubergine"],["🥑","avocado"],
        ["🥦","broccoli"],["🥬","leafy green salad salat"],["🥒","cucumber gurke"],["🌶️","hot pepper chili"],
        ["🫑","bell pepper paprika"],["🌽","corn mais"],["🥕","carrot karotte"],["🫒","olive"],
        ["🧄","garlic knoblauch"],["🧅","onion zwiebel"],["🥔","potato kartoffel"],["🍠","sweet potato"],
        ["🥐","croissant breakfast"],["🥯","bagel"],["🍞","bread brot"],["🥖","baguette bread"],
        ["🥨","pretzel brezel"],["🧀","cheese käse"],["🥚","egg ei"],["🍳","frying egg breakfast"],
        ["🧈","butter"],["🥞","pancakes pfannkuchen"],["🧇","waffle waffel"],["🥓","bacon speck"],
        ["🥩","steak meat fleisch"],["🍗","poultry leg chicken"],["🍖","meat bone"],["🌭","hot dog wurst"],
        ["🍔","burger hamburger"],["🍟","fries pommes"],["🍕","pizza"],["🫓","flatbread"],
        ["🥪","sandwich"],["🥙","stuffed flatbread kebab"],["🧆","falafel"],["🌮","taco"],
        ["🌯","burrito wrap"],["🥗","green salad salat"],["🥘","paella pan"],["🫕","fondue"],
        ["🍝","spaghetti pasta nudeln"],["🍜","ramen noodles soup suppe"],["🍲","pot food stew"],["🍛","curry rice"],
        ["🍣","sushi"],["🍱","bento box"],["🥟","dumpling"],["🍤","fried shrimp"],
        ["🍙","rice ball"],["🍚","cooked rice reis"],["🍘","rice cracker"],["🥡","takeout box"],
        ["🍦","soft ice cream eis"],["🍧","shaved ice"],["🍨","ice cream eis"],["🍩","donut doughnut"],
        ["🍪","cookie keks"],["🎂","birthday cake kuchen"],["🍰","shortcake cake kuchen"],["🧁","cupcake muffin"],
        ["🥧","pie"],["🍫","chocolate bar schokolade"],["🍬","candy bonbon"],["🍭","lollipop"],
        ["🍮","custard pudding"],["🍯","honey pot honig"],["🍿","popcorn movie"],["🥜","peanuts"],
        ["☕","coffee hot cafe kaffee"],["🫖","teapot tee"],["🍵","green tea matcha tee"],["🧃","juice box saft"],
        ["🥤","cup straw soda"],["🧋","bubble tea boba"],["🥛","glass milk milch"],["🍺","beer mug bier prost"],
        ["🍻","clinking beer mugs bier prost"],["🥂","champagne cheers sekt prost"],["🍷","wine glass wein"],["🥃","whiskey tumbler"],
        ["🍸","cocktail martini"],["🍹","tropical drink cocktail"],["🧉","mate"],["🍾","champagne bottle"],
        ["🧊","ice cube"],["🍽️","plate fork knife dinner"]
      ],
    },
    {
      id: "travel",
      icon: "✈️",
      title: "Travel & Places",
      keywords: "car plane train ship rocket map city house beach mountain auto flugzeug urlaub reise",
      items: [
        ["🚗","car automobile drive auto"],["🚕","taxi cab"],["🚙","suv car"],["🚌","bus"],
        ["🚎","trolleybus"],["🏎️","racing car f1 fast"],["🚓","police car"],["🚑","ambulance"],
        ["🚒","fire engine"],["🚐","minibus van"],["🛻","pickup truck"],["🚚","delivery truck lkw"],
        ["🚜","tractor"],["🛵","scooter vespa"],["🏍️","motorcycle bike motorrad"],["🚲","bicycle bike fahrrad"],
        ["🛴","kick scooter"],["🚂","locomotive train zug"],["🚆","train bahn"],["🚄","high speed train ice"],
        ["🚇","metro subway u-bahn"],["🚊","tram straßenbahn"],["✈️","airplane flight travel flugzeug urlaub"],
        ["🛫","airplane departure takeoff"],["🛬","airplane arrival landing"],["🚁","helicopter"],["🛶","canoe kayak"],
        ["⛵","sailboat sailing segeln"],["🚤","speedboat"],["🛥️","motor boat yacht"],["🛳️","cruise ship schiff"],
        ["⛴️","ferry"],["⚓","anchor anker"],["🚀","rocket launch space rakete"],["🛸","flying saucer ufo"],
        ["🛰️","satellite"],["🗺️","world map karte"],["🧭","compass kompass"],["🏔️","snow mountain berg"],
        ["⛰️","mountain berg"],["🌋","volcano vulkan"],["🗻","mount fuji"],["🏕️","camping tent zelt"],
        ["🏖️","beach umbrella vacation strand urlaub"],["🏜️","desert wüste"],["🏝️","desert island insel"],
        ["🏞️","national park nature"],["🏟️","stadium arena"],["🏛️","classical building museum"],["🏗️","building construction"],
        ["🏠","house home haus"],["🏡","house garden home"],["🏢","office building büro"],["🏥","hospital krankenhaus"],
        ["🏦","bank"],["🏨","hotel"],["🏪","convenience store shop"],["🏫","school schule"],
        ["🏰","castle schloss burg"],["🗼","tokyo tower"],["🗽","statue of liberty"],["⛪","church kirche"],
        ["🕌","mosque"],["🕍","synagogue"],["⛲","fountain brunnen"],["⛺","tent camping"],
        ["🌁","foggy bridge"],["🌃","night stars city"],["🏙️","cityscape skyline stadt"],["🌄","sunrise mountains"],
        ["🌅","sunrise sunset sonnenaufgang"],["🌆","cityscape dusk"],["🌇","sunset sonnenuntergang"],["🌉","bridge night"],
        ["🎡","ferris wheel"],["🎢","roller coaster"],["🚦","traffic light ampel"],["⛽","fuel pump gas tankstelle"],
        ["🚧","construction barrier"],["🧳","luggage suitcase travel koffer urlaub"],["⏰","alarm clock wecker"],["⏱️","stopwatch timer"],
        ["⏳","hourglass time zeit"],["⌚","watch uhr"]
      ],
    },
    {
      id: "activities",
      icon: "⚽",
      title: "Activities & Sports",
      keywords: "sport game music art movie play ball fitness musik spiel film",
      items: [
        ["⚽","soccer football fußball"],["🏀","basketball"],["🏈","american football"],["⚾","baseball"],
        ["🥎","softball"],["🎾","tennis"],["🏐","volleyball"],["🏉","rugby"],
        ["🥏","flying disc frisbee"],["🎱","pool billiards 8 ball"],["🪀","yo-yo"],["🏓","ping pong table tennis"],
        ["🏸","badminton"],["🏒","ice hockey"],["🏑","field hockey"],["🥍","lacrosse"],
        ["🏏","cricket"],["⛳","golf"],["🪁","kite drachen"],["🏹","bow arrow archery"],
        ["🎣","fishing angeln"],["🤿","diving mask snorkel"],["🥊","boxing glove"],["🥋","martial arts karate"],
        ["🎽","running shirt"],["🛹","skateboard"],["🛼","roller skate"],["🛷","sled schlitten"],
        ["⛸️","ice skate"],["🥌","curling"],["🎿","skis skiing ski"],["🏂","snowboard"],
        ["🏋️","weight lifting gym fitness"],["🤼","wrestling"],["🤸","cartwheel gymnastics"],["🤺","fencing"],
        ["🏊","swimming schwimmen"],["🚣","rowing"],["🧗","climbing klettern"],["🚴","biking cycling radfahren"],
        ["🏇","horse racing"],["🎯","bullseye dart target ziel"],["🎳","bowling"],["🎮","video game controller gaming zocken"],
        ["🕹️","joystick arcade"],["🎰","slot machine casino"],["🎲","game die dice würfel"],["🧩","puzzle piece"],
        ["♟️","chess pawn schach"],["🎭","performing arts theater"],["🎨","artist palette paint art kunst"],["🧵","thread"],
        ["🧶","yarn knitting"],["🎼","musical score notes"],["🎤","microphone karaoke singen"],["🎧","headphones audio music kopfhörer"],
        ["🎷","saxophone jazz"],["🪗","accordion"],["🎸","guitar rock gitarre"],["🎹","piano keyboard klavier"],
        ["🎺","trumpet"],["🎻","violin geige"],["🪕","banjo"],["🥁","drum schlagzeug"],
        ["🎵","musical note musik"],["🎶","musical notes musik"],["🎬","clapper board movie film kino"],["🎞️","film frames"],
        ["📽️","film projector"],["🎟️","admission tickets"],["🎫","ticket"],["🎪","circus tent"],
        ["📚","books reading bücher"],["📖","open book buch"],["📰","newspaper zeitung"]
      ],
    },
    {
      id: "objects",
      icon: "💻",
      title: "Objects & Tech",
      keywords: "phone computer lock key money mail tool tech handy laptop schloss geld buch",
      items: [
        ["📱","mobile phone smartphone handy"],["📲","phone arrow"],["☎️","telephone"],["📞","telephone receiver call"],
        ["💻","laptop computer notebook"],["🖥️","desktop computer pc"],["🖨️","printer drucker"],["⌨️","keyboard tastatur"],
        ["🖱️","computer mouse"],["💾","floppy disk save"],["💿","cd disc"],["📀","dvd"],
        ["🔋","battery akku"],["🪫","low battery"],["🔌","electric plug stecker"],["💡","light bulb idea idee lampe"],
        ["🔦","flashlight torch taschenlampe"],["🕯️","candle"],["📡","satellite antenna signal"],["📷","camera photo kamera foto"],
        ["📸","camera flash"],["📹","video camera"],["🎥","movie camera"],["📺","television tv fernseher"],
        ["📻","radio"],["🎙️","studio microphone podcast"],["🎚️","level slider"],["🎛️","control knobs"],
        ["🔒","locked security private e2ee schloss"],["🔓","unlocked open"],["🔏","lock pen"],["🔐","locked key secure"],
        ["🔑","key password schlüssel"],["🗝️","old key"],["🛡️","shield security protect schutz"],["🧲","magnet"],
        ["🔧","wrench tool werkzeug"],["🔨","hammer"],["⚒️","hammer pick"],["🛠️","hammer wrench tools"],
        ["🪛","screwdriver"],["⚙️","gear settings einstellungen"],["⛓️","chains"],["🔗","link url"],
        ["📎","paperclip attach anhang"],["🖇️","linked paperclips"],["📌","pushpin pin"],["📍","round pushpin location ort"],
        ["✂️","scissors schere"],["📏","ruler"],["📐","triangular ruler"],["📝","memo note write notiz"],
        ["✏️","pencil stift"],["🖊️","pen kugelschreiber"],["🖍️","crayon"],["📁","file folder ordner"],
        ["📂","open folder"],["🗂️","card index dividers"],["📅","calendar date kalender"],["📆","tear off calendar"],
        ["🗒️","spiral notepad"],["🗓️","spiral calendar"],["📊","bar chart stats"],["📈","chart increasing stonks"],
        ["📉","chart decreasing"],["📋","clipboard"],["📦","package box delivery paket"],["✉️","envelope email mail brief"],
        ["📧","e-mail"],["📨","incoming envelope"],["📩","envelope arrow"],["📤","outbox tray"],
        ["📥","inbox tray"],["📬","mailbox"],["💰","money bag rich geld"],["💵","dollar bill cash"],
        ["💶","euro banknote geld"],["💷","pound banknote"],["💴","yen banknote"],["💳","credit card karte"],
        ["🧾","receipt quittung"],["🛒","shopping cart einkaufswagen"],["🛍️","shopping bags"],["🎒","backpack rucksack"],
        ["💼","briefcase work arbeit"],["👓","glasses brille"],["🕶️","sunglasses sonnenbrille"],["☂️","umbrella"],
        ["💊","pill medicine medizin"],["🩹","adhesive bandage pflaster"],["🩺","stethoscope"],["🧬","dna science"],
        ["🔬","microscope science"],["🔭","telescope"],["🧪","test tube"],["🧹","broom"],
        ["🧺","basket"],["🧼","soap"],["🧽","sponge"],["🗑️","wastebasket trash müll"]
      ],
    },
    {
      id: "symbols",
      icon: "✅",
      title: "Symbols & Arrows",
      keywords: "check cross warning arrow info question number yes no symbol zeichen pfeil",
      items: [
        ["✅","check mark done yes ok fertig ja"],["☑️","check box"],["✔️","check mark"],["❌","cross mark no wrong nein falsch"],
        ["❎","cross mark button"],["➕","plus add"],["➖","minus subtract"],["➗","divide"],
        ["✖️","multiply"],["🟰","equals"],["♾️","infinity forever unendlich"],["‼️","double exclamation"],
        ["⁉️","exclamation question"],["❓","question mark frage"],["❔","white question"],["❕","white exclamation"],
        ["❗","exclamation important achtung"],["⚠️","warning caution alert warnung"],["🚫","prohibited forbidden verboten"],["⛔","no entry stop"],
        ["🛑","stop sign"],["🔞","no one under 18"],["📵","no mobile phones"],["🔇","muted speaker silent"],
        ["🔈","speaker low"],["🔉","speaker medium"],["🔊","speaker loud volume"],["🔔","bell notification glocke"],
        ["🔕","bell slash muted"],["📢","loudspeaker announce"],["📣","megaphone"],["ℹ️","information info"],
        ["🆘","sos help hilfe"],["🆗","ok button"],["🆕","new neu"],["🆓","free kostenlos"],
        ["🆙","up"],["🆒","cool"],["🔝","top"],["🔜","soon bald"],
        ["🔙","back zurück"],["🔚","end ende"],["🔛","on"],["♻️","recycle green"],
        ["🔄","counterclockwise arrows refresh reload"],["🔁","repeat loop"],["🔂","repeat single"],["🔀","shuffle"],
        ["▶️","play"],["⏸️","pause"],["⏹️","stop"],["⏺️","record"],
        ["⏭️","next track"],["⏮️","previous track"],["⏩","fast forward"],["⏪","rewind"],
        ["⬆️","up arrow"],["↗️","up right arrow"],["➡️","right arrow"],["↘️","down right arrow"],
        ["⬇️","down arrow"],["↙️","down left arrow"],["⬅️","left arrow"],["↖️","up left arrow"],
        ["↕️","up down arrow"],["↔️","left right arrow"],["↩️","return undo arrow"],["↪️","forward arrow"],
        ["0️⃣","zero 0"],["1️⃣","one 1"],["2️⃣","two 2"],["3️⃣","three 3"],
        ["4️⃣","four 4"],["5️⃣","five 5"],["6️⃣","six 6"],["7️⃣","seven 7"],
        ["8️⃣","eight 8"],["9️⃣","nine 9"],["🔟","ten 10"],["#️⃣","hash number"],
        ["🔴","red circle"],["🟠","orange circle"],["🟡","yellow circle"],["🟢","green circle"],
        ["🔵","blue circle"],["🟣","purple circle"],["⚫","black circle"],["⚪","white circle"]
      ],
    },
    {
      id: "flags",
      icon: "🏁",
      title: "Flags",
      keywords: "flag country nation world flagge land",
      items: [
        ["🏁","checkered flag race finish"],["🚩","triangular red flag"],["🎌","crossed flags"],["🏴","black flag"],
        ["🏳️","white flag"],["🏳️‍🌈","rainbow pride flag"],["🏳️‍⚧️","transgender flag"],["🏴‍☠️","pirate flag"],
        ["🇺🇳","united nations un"],["🇪🇺","european union eu europa"],
        ["🇩🇪","germany deutschland de"],["🇦🇹","austria österreich at"],["🇨🇭","switzerland schweiz ch"],["🇺🇸","united states usa america us"],
        ["🇬🇧","united kingdom uk britain england"],["🇫🇷","france frankreich fr"],["🇮🇹","italy italien it"],["🇪🇸","spain spanien es"],
        ["🇵🇹","portugal pt"],["🇳🇱","netherlands holland niederlande nl"],["🇧🇪","belgium belgien be"],["🇱🇺","luxembourg lu"],
        ["🇩🇰","denmark dänemark dk"],["🇸🇪","sweden schweden se"],["🇳🇴","norway norwegen no"],["🇫🇮","finland finnland fi"],
        ["🇮🇸","iceland island is"],["🇮🇪","ireland irland ie"],["🇵🇱","poland polen pl"],["🇨🇿","czechia tschechien cz"],
        ["🇸🇰","slovakia sk"],["🇭🇺","hungary ungarn hu"],["🇷🇴","romania ro"],["🇧🇬","bulgaria bg"],
        ["🇭🇷","croatia kroatien hr"],["🇸🇮","slovenia si"],["🇬🇷","greece griechenland gr"],["🇹🇷","turkey türkei tr"],
        ["🇺🇦","ukraine ua"],["🇨🇦","canada kanada ca"],["🇲🇽","mexico mexiko mx"],["🇧🇷","brazil brasilien br"],
        ["🇦🇷","argentina argentinien ar"],["🇨🇱","chile cl"],["🇨🇴","colombia co"],["🇵🇪","peru pe"],
        ["🇯🇵","japan jp"],["🇰🇷","south korea korea kr"],["🇨🇳","china cn"],["🇹🇼","taiwan tw"],
        ["🇮🇳","india indien in"],["🇹🇭","thailand th"],["🇻🇳","vietnam vn"],["🇸🇬","singapore sg"],
        ["🇮🇩","indonesia id"],["🇵🇭","philippines ph"],["🇦🇺","australia australien au"],["🇳🇿","new zealand neuseeland nz"],
        ["🇿🇦","south africa südafrika za"],["🇪🇬","egypt ägypten eg"],["🇲🇦","morocco marokko ma"],["🇰🇪","kenya ke"],
        ["🇳🇬","nigeria ng"],["🇦🇪","uae dubai emirates ae"],["🇸🇦","saudi arabia sa"],["🇮🇱","israel il"]
      ],
    },
  ];

  // Build flat searchable index once at load (separating exact item keywords from category keywords)
  const SEARCH_INDEX = [];
  for (const cat of CATEGORIES) {
    const catKw = (cat.title + " " + (cat.keywords || "")).toLowerCase();
    for (const [emoji, kw] of cat.items) {
      SEARCH_INDEX.push({
        emoji,
        catId: cat.id,
        itemText: (emoji + " " + (kw || "")).toLowerCase(),
        fullText: (emoji + " " + (kw || "") + " " + catKw).toLowerCase(),
      });
    }
  }

  function search(query) {
    const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return [];
    const direct = [];
    const fallback = [];
    const seen = new Set();
    for (const entry of SEARCH_INDEX) {
      if (seen.has(entry.emoji)) continue;
      if (terms.every((t) => entry.itemText.includes(t))) {
        seen.add(entry.emoji);
        direct.push(entry.emoji);
      } else if (terms.every((t) => entry.fullText.includes(t))) {
        seen.add(entry.emoji);
        fallback.push(entry.emoji);
      }
    }
    return (direct.length ? direct : fallback).slice(0, 160);
  }

  window.MAPP_EMOJIS = {
    SKIN_TONES,
    CATEGORIES,
    applySkinTone,
    search,
  };
})();
