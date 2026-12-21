/**
 * The 11 Frost Cup rosters as the organizer pasted them (also the text pasted in the Paste roster tests and the 11-team rehearsal).
 * Quirks kept on purpose: a quoted nickname, one-name lines (Abraham, KKB), accents, short first names, and a surname spelled differently
 * from the account (Tristan Gonzales v the account Tristan Gonzalez).
 */
export const FROST_CUP_ROSTERS: Array<{ team: string; players: string[] }> = [
  { team: "Mozz FC", players: ["Dren Dobruna", "Arian Recinos", "Malik Samms", "Alex Vaz", "Antony \"Tony\" Recinos", "David Urrutia"] },
  { team: "Mandem", players: ["Josh Bolma", "Abraham", "KKB", "Joao Miranda", "Dylan Hoke", "Oury Diane", "Mo Kane"] },
  { team: "FC Bones", players: ["Oliver Stafford", "Ali Taleb", "Gabriel Chávez", "Gianluca Armellino", "David Lucero", "Brady Carrera", "Kauan Ribiero", "David Vilavilcenia", "Jeremy Medrana"] },
  { team: "Athletic Club Rock Throwers", players: ["Finn Hoefer", "Riley Priddy", "Sam Davis", "Aidan Curtis", "Andrew Tremante", "Juan Perez"] },
  { team: "Kydes FC", players: ["Arlo Sollinger", "Joey Nicolia", "Clem Cartwright", "Gavin Krauss", "Josai Vereen", "Will Stillman", "Matt Stanislavsky"] },
  { team: "Taka Taka", players: ["Jero Vasquez", "Matthew Rocha", "Bamfa Fofana", "Brandon Marcal", "Gabriel Souza", "Daniel Olivera"] },
  { team: "Tuttle FC", players: ["Kaden Zion", "Leo Khang", "Tommy Broderick", "Jasper Cox", "Ronan Kiter", "Lex Cox", "David Cho"] },
  { team: "2 Goals 1 Cup", players: ["Eliot Melgar", "Sebastian Navarro", "Edvin Gutierrez", "Ibrahim Hanaif", "Richard Nascimento", "Lorenzo Lauria", "Mathew Alvez"] },
  { team: "Harrison FC", players: ["Samuel Mullen", "JP Lockwood", "Owen Coffey", "Arata Yamazaki", "Aaron Guerrero", "Nate Dunlop"] },
  { team: "Webbs Wheelhouse v1", players: ["Bryan Pena", "Emmet Shea", "Arturo Contador", "Kevin Medina", "Anthony Suarez", "Nicolas Juliano", "Danny Dokov"] },
  { team: "Dawgs FC", players: ["Tristan Gonzales", "Evan Fletcher", "Miles Deiulis", "Rinor Limani", "Jack Carlos", "Reamon Curis", "Milton Jimenez", "Liam Totten", "Owen Bull"] },
];

export const FROST_CUP_ROSTER_TEXT = FROST_CUP_ROSTERS.map((r) => [r.team, ...r.players].join("\n")).join("\n");

/** For the tests: the account each typed line should find, when it is NOT just the typed first and last name. */
export type AccountSpec = { first: string; last: string; username: string };
export const ACCOUNT_FOR_LINE: Record<string, AccountSpec | null> = {
  'Antony "Tony" Recinos': { first: "Tony", last: "Recinos", username: "tonyrecinos" },
  "Josh Bolma": { first: "Joshua", last: "Bolma", username: "joshuabolma" },
  Abraham: { first: "Abraham", last: "Okafor", username: "abrahamokafor" },
  KKB: null,
  "Mo Kane": { first: "Mohammed", last: "Kane", username: "mohammedkane" },
  "Gabriel Chávez": { first: "Gabriel", last: "Chavez", username: "gabrielchavez" },
  "Sam Davis": { first: "Samuel", last: "Davis", username: "samueldavis" },
  "Joey Nicolia": { first: "Joseph", last: "Nicolia", username: "josephnicolia" },
  "Will Stillman": { first: "William", last: "Stillman", username: "williamstillman" },
  "Matt Stanislavsky": { first: "Matthew", last: "Stanislavsky", username: "mattstan" },
  "Daniel Olivera": { first: "Danny", last: "Olivera", username: "dannyolivera" },
  "Gabriel Souza": { first: "Gabe", last: "Souza", username: "gabesouza" },
  "Tommy Broderick": { first: "Thomas", last: "Broderick", username: "thomasbroderick" },
  "Mathew Alvez": { first: "Matthew", last: "Alvez", username: "matthewalvez" },
  "Samuel Mullen": { first: "Sam", last: "Mullen", username: "sammullen" },
  "Nate Dunlop": { first: "Nathan", last: "Dunlop", username: "nathandunlop" },
  "Anthony Suarez": { first: "Tony", last: "Suarez", username: "tonysuarez" },
  "Nicolas Juliano": { first: "Nick", last: "Juliano", username: "nickjuliano" },
  "Danny Dokov": { first: "Daniel", last: "Dokov", username: "danieldokov" },
  "Jack Carlos": { first: "John", last: "Carlos", username: "johncarlos" },
  // the closest account is spelled differently: the preview must offer it as a similar account, never add it by itself
  "Tristan Gonzales": { first: "Tristan", last: "Gonzalez", username: "tristanjgonzalez" },
};
