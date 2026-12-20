/**
 * The Frost Cup group schedule as the organizer wrote it: 11 teams in ONE table, 33 hand-picked matches (each team plays 6 different
 * opponents), 9-minute games every 10 minutes, 4 fields. Lines are "time, field, team A, team B". Used by the unit tests and by the
 * 11-team dress rehearsal (scenario D).
 */
export const FROST_CUP_TEAMS = [
  "Mozz FC",
  "Dawgs FC",
  "Mandem",
  "2 Goals 1 Cup",
  "FC Bones",
  "Taka Taka",
  "Webbs Wheelhouse v1",
  "Athletic Club Rock Throwers",
  "Tuttle FC",
  "Harrison FC",
  "Kydes FC",
] as const;

export const FROST_CUP_SCHEDULE = `10:00,1,Mozz FC,Dawgs FC
10:00,2,Mandem,2 Goals 1 Cup
10:00,3,FC Bones,Taka Taka
10:00,4,Webbs Wheelhouse v1,Athletic Club Rock Throwers
10:10,1,Mozz FC,Webbs Wheelhouse v1
10:10,2,Mandem,Tuttle FC
10:10,3,FC Bones,Harrison FC
10:10,4,Dawgs FC,Kydes FC
10:20,1,Athletic Club Rock Throwers,Kydes FC
10:20,2,Taka Taka,2 Goals 1 Cup
10:20,3,Tuttle FC,Harrison FC
10:30,1,Mozz FC,Athletic Club Rock Throwers
10:30,2,Mandem,FC Bones
10:30,3,Webbs Wheelhouse v1,Taka Taka
10:30,4,Dawgs FC,2 Goals 1 Cup
10:40,1,Mozz FC,Harrison FC
10:40,2,Mandem,Dawgs FC
10:40,3,FC Bones,Kydes FC
10:40,4,Webbs Wheelhouse v1,Tuttle FC
10:50,1,Athletic Club Rock Throwers,Tuttle FC
10:50,2,Kydes FC,Taka Taka
10:50,3,Harrison FC,2 Goals 1 Cup
11:00,1,Mozz FC,Mandem
11:00,2,FC Bones,Athletic Club Rock Throwers
11:00,3,Webbs Wheelhouse v1,2 Goals 1 Cup
11:10,1,Mozz FC,Taka Taka
11:10,2,FC Bones,Webbs Wheelhouse v1
11:10,3,Dawgs FC,Tuttle FC
11:10,4,Kydes FC,Harrison FC
11:20,1,Mandem,Kydes FC
11:20,2,Athletic Club Rock Throwers,2 Goals 1 Cup
11:20,3,Dawgs FC,Harrison FC
11:20,4,Taka Taka,Tuttle FC`;
